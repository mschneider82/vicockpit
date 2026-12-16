package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Official fault code database of Viessmann (service-documents/v3/error-database): per product the A and F
// codes with the behaviour of the system, the possible causes and what to do. The product is the material
// number, the first 7 digits of the 16-digit serial (device.serial). The database is public, needs no token
// and does not count against the daily limit of the IoT API.
//
// It complements error_codes.go: each product is fetched once and kept in the event database (refreshed
// monthly); looking up a code only reads the local copy, never the Viessmann API.

const (
	faultCatalogURL      = "https://api.viessmann-climatesolutions.com/service-documents/v3/error-database"
	faultCatalogLanguage = "de"
	faultCatalogCountry  = "DE"
	faultCatalogRefresh  = 30 * 24 * time.Hour // Refetch a known product
	faultCatalogRetry    = 24 * time.Hour      // After an error or an unknown product
	faultCatalogInterval = time.Hour           // How often the sync looks for due products
	faultCatalogMaxCodes = 50                  // Codes per lookup request
)

// FaultCause is one possible cause of a code with what to do about it
type FaultCause struct {
	Cause   string `json:"cause"`
	Measure string `json:"measure"`
}

// FaultCatalogEntry is a code of the official database, as plain text
type FaultCatalogEntry struct {
	Code            string       `json:"code"`
	Title           string       `json:"title"`
	SystemBehaviour string       `json:"systemBehaviour"`
	Causes          []FaultCause `json:"causes"`
}

type faultCatalogProduct struct {
	FetchedAt time.Time
	Status    int // HTTP status of the last fetch, 0 = network error
	Codes     map[string]FaultCatalogEntry
}

var (
	faultCatalogMu       sync.Mutex
	faultCatalogDevices  = map[string]string{}               // gateway/device -> material number
	faultCatalogProducts = map[string]*faultCatalogProduct{} // material number -> catalog
	faultCatalogTablesDB *sql.DB                             // Database the tables were ensured in
	faultCatalogTrigger  = make(chan struct{}, 1)
	faultCatalogClient   = &http.Client{Timeout: 30 * time.Second}
)

func faultCatalogDeviceKey(gatewaySerial, deviceID string) string {
	if deviceID == "" {
		deviceID = "0"
	}
	return gatewaySerial + "/" + deviceID
}

// materialNumberFromSerial returns the first 7 digits of a Viessmann serial, or "" if it doesn't look like one
func materialNumberFromSerial(serial string) string {
	serial = strings.TrimSpace(serial)
	if len(serial) < 14 {
		return ""
	}
	for _, r := range serial[:7] {
		if r < '0' || r > '9' {
			return ""
		}
	}
	return serial[:7]
}

// faultCatalogDB returns the event database with the catalog tables, or nil if it isn't open.
// The catalog then only lives in memory.
func faultCatalogDB() *sql.DB {
	dbMutex.RLock()
	db := eventDB
	ok := dbInitialized && db != nil
	dbMutex.RUnlock()
	if !ok {
		return nil
	}
	faultCatalogMu.Lock()
	ensured := faultCatalogTablesDB == db
	faultCatalogMu.Unlock()
	if ensured {
		return db
	}
	_, err := db.Exec(`
	CREATE TABLE IF NOT EXISTS fault_catalog_devices (
		gateway_serial TEXT NOT NULL,
		device_id TEXT NOT NULL,
		material_number TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		PRIMARY KEY (gateway_serial, device_id)
	);
	CREATE TABLE IF NOT EXISTS fault_catalog_products (
		material_number TEXT NOT NULL,
		language TEXT NOT NULL,
		fetched_at TEXT NOT NULL,
		status INTEGER NOT NULL,
		code_count INTEGER NOT NULL,
		PRIMARY KEY (material_number, language)
	);
	CREATE TABLE IF NOT EXISTS fault_catalog (
		material_number TEXT NOT NULL,
		language TEXT NOT NULL,
		code TEXT NOT NULL,
		title TEXT,
		system_behaviour TEXT,
		causes TEXT,
		PRIMARY KEY (material_number, language, code)
	);`)
	if err != nil {
		log.Printf("Fault catalog: creating tables failed: %v\n", err)
		return nil
	}
	faultCatalogMu.Lock()
	faultCatalogTablesDB = db
	faultCatalogMu.Unlock()
	return db
}

// faultCatalogNoteDevice remembers the product of a device from its features (called for every features fetch)
func faultCatalogNoteDevice(gatewaySerial, deviceID string, features []Feature) {
	if gatewaySerial == "" {
		return
	}
	if deviceID == "" {
		deviceID = "0"
	}
	material := ""
	for _, name := range []string{"device.serial", "heating.boiler.serial"} {
		for _, f := range features {
			if f.Feature != name {
				continue
			}
			if v, ok := f.Properties["value"].(map[string]any); ok {
				if s, ok := v["value"].(string); ok {
					material = materialNumberFromSerial(s)
				}
			}
		}
		if material != "" {
			break
		}
	}
	if material == "" {
		return
	}

	key := faultCatalogDeviceKey(gatewaySerial, deviceID)
	faultCatalogMu.Lock()
	known := faultCatalogDevices[key] == material
	faultCatalogDevices[key] = material
	faultCatalogMu.Unlock()
	if known {
		return
	}
	if db := faultCatalogDB(); db != nil {
		if _, err := db.Exec(`INSERT INTO fault_catalog_devices (gateway_serial, device_id, material_number, updated_at) VALUES (?, ?, ?, ?)
			ON CONFLICT(gateway_serial, device_id) DO UPDATE SET material_number = excluded.material_number, updated_at = excluded.updated_at`,
			gatewaySerial, deviceID, material, time.Now().UTC().Format(time.RFC3339)); err != nil {
			log.Printf("Fault catalog: storing device failed: %v\n", err)
		}
	}
	select {
	case faultCatalogTrigger <- struct{}{}:
	default:
	}
}

// faultCatalogMaterial returns the material number of a device, from memory or the database
func faultCatalogMaterial(gatewaySerial, deviceID string) string {
	key := faultCatalogDeviceKey(gatewaySerial, deviceID)
	faultCatalogMu.Lock()
	material := faultCatalogDevices[key]
	faultCatalogMu.Unlock()
	if material != "" {
		return material
	}
	db := faultCatalogDB()
	if db == nil {
		return ""
	}
	if deviceID == "" {
		deviceID = "0"
	}
	if db.QueryRow(`SELECT material_number FROM fault_catalog_devices WHERE gateway_serial = ? AND device_id = ?`,
		gatewaySerial, deviceID).Scan(&material) != nil {
		return ""
	}
	faultCatalogMu.Lock()
	faultCatalogDevices[key] = material
	faultCatalogMu.Unlock()
	return material
}

// faultCatalogProductFor returns the catalog of a product from memory, loading it from the database once
func faultCatalogProductFor(material string) *faultCatalogProduct {
	faultCatalogMu.Lock()
	p := faultCatalogProducts[material]
	faultCatalogMu.Unlock()
	if p != nil {
		return p
	}
	db := faultCatalogDB()
	if db == nil {
		return nil
	}
	var fetchedAt string
	p = &faultCatalogProduct{Codes: map[string]FaultCatalogEntry{}}
	if db.QueryRow(`SELECT fetched_at, status FROM fault_catalog_products WHERE material_number = ? AND language = ?`,
		material, faultCatalogLanguage).Scan(&fetchedAt, &p.Status) != nil {
		return nil
	}
	p.FetchedAt, _ = time.Parse(time.RFC3339, fetchedAt)
	rows, err := db.Query(`SELECT code, title, system_behaviour, causes FROM fault_catalog WHERE material_number = ? AND language = ?`,
		material, faultCatalogLanguage)
	if err != nil {
		return nil
	}
	defer rows.Close()
	for rows.Next() {
		var e FaultCatalogEntry
		var title, behaviour, causes sql.NullString
		if rows.Scan(&e.Code, &title, &behaviour, &causes) != nil {
			continue
		}
		e.Title, e.SystemBehaviour = title.String, behaviour.String
		json.Unmarshal([]byte(causes.String), &e.Causes)
		p.Codes[e.Code] = e
	}
	if rows.Err() != nil {
		return nil
	}
	faultCatalogMu.Lock()
	faultCatalogProducts[material] = p
	faultCatalogMu.Unlock()
	return p
}

// faultCatalogLookup returns the official entry of a code for a device, or nil
func faultCatalogLookup(gatewaySerial, deviceID, code string) *FaultCatalogEntry {
	material := faultCatalogMaterial(gatewaySerial, deviceID)
	if material == "" {
		return nil
	}
	p := faultCatalogProductFor(material)
	if p == nil {
		return nil
	}
	if e, ok := p.Codes[strings.ToUpper(strings.TrimSpace(code))]; ok {
		return &e
	}
	return nil
}

// --- Sync ---

// StartFaultCatalogSync fetches the catalogs of the known products in the background
func StartFaultCatalogSync(ctx context.Context) {
	go func() {
		ticker := time.NewTicker(faultCatalogInterval)
		defer ticker.Stop()
		for {
			faultCatalogSyncDue(ctx)
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			case <-faultCatalogTrigger:
			}
		}
	}()
}

// faultCatalogSyncDue fetches every known product whose copy is missing or old
func faultCatalogSyncDue(ctx context.Context) {
	materials := map[string]bool{}
	if db := faultCatalogDB(); db != nil {
		if rows, err := db.Query(`SELECT DISTINCT material_number FROM fault_catalog_devices`); err == nil {
			for rows.Next() {
				var m string
				if rows.Scan(&m) == nil {
					materials[m] = true
				}
			}
			if err := rows.Err(); err != nil {
				log.Printf("Fault catalog: reading devices failed: %v\n", err)
			}
			rows.Close()
		}
	}
	faultCatalogMu.Lock()
	for _, m := range faultCatalogDevices {
		materials[m] = true
	}
	faultCatalogMu.Unlock()

	first := true
	for material := range materials {
		p := faultCatalogProductFor(material)
		if p != nil {
			maxAge := faultCatalogRefresh
			if p.Status != http.StatusOK {
				maxAge = faultCatalogRetry
			}
			if time.Since(p.FetchedAt) < maxAge {
				continue
			}
		}
		if !first {
			select { // Gently, one product after the other
			case <-ctx.Done():
				return
			case <-time.After(2 * time.Second):
			}
		}
		first = false
		faultCatalogFetch(ctx, material)
	}
}

// faultCatalogFetch fetches the catalog of a product and stores it
func faultCatalogFetch(ctx context.Context, material string) {
	query := url.Values{"materialNumber": {material}, "countryCode": {faultCatalogCountry}, "languageCode": {faultCatalogLanguage}}
	p := &faultCatalogProduct{FetchedAt: time.Now(), Codes: map[string]FaultCatalogEntry{}}
	req, err := http.NewRequestWithContext(ctx, "GET", faultCatalogURL+"?"+query.Encode(), nil)
	if err == nil {
		req.Header.Set("Accept", "application/json")
		var resp *http.Response
		if resp, err = faultCatalogClient.Do(req); err == nil {
			p.Status = resp.StatusCode
			if resp.StatusCode == http.StatusOK {
				var data struct {
					FaultCodes []struct {
						FaultCode             string `json:"faultCode"`
						ShortDescription      string `json:"shortdescription"`
						SystemCharacteristics string `json:"systemCharacteristics"`
						Causes                []struct {
							Cause   string `json:"cause"`
							Measure string `json:"measure"`
						} `json:"causes"`
					} `json:"faultCodes"`
				}
				if err = json.NewDecoder(io.LimitReader(resp.Body, 20<<20)).Decode(&data); err == nil {
					for _, f := range data.FaultCodes {
						code := strings.ToUpper(strings.TrimSpace(f.FaultCode))
						if code == "" {
							continue
						}
						e := FaultCatalogEntry{Code: code, SystemBehaviour: htmlToPlainText(f.SystemCharacteristics)}
						for _, c := range f.Causes {
							cause := FaultCause{Cause: htmlToPlainText(c.Cause), Measure: htmlToPlainText(c.Measure)}
							if cause.Cause != "" || cause.Measure != "" {
								e.Causes = append(e.Causes, cause)
							}
						}
						e.Title = htmlToPlainText(f.ShortDescription)
						if e.Title == "" && len(e.Causes) == 1 {
							e.Title = firstLine(e.Causes[0].Cause)
						}
						if e.Title == "" {
							e.Title = firstLine(e.SystemBehaviour)
						}
						p.Codes[code] = e
					}
				} else {
					p.Status = 0
				}
			}
			resp.Body.Close()
		}
	}
	if err != nil {
		log.Printf("Fault catalog %s: %v\n", material, err)
	} else {
		log.Printf("Fault catalog %s: status %d, %d codes\n", material, p.Status, len(p.Codes))
	}
	if ctx.Err() != nil {
		return
	}

	// A failed refetch keeps the codes of the last good fetch
	if p.Status != http.StatusOK {
		if old := faultCatalogProductFor(material); old != nil && len(old.Codes) > 0 {
			p.Codes = old.Codes
		}
	}
	if db := faultCatalogDB(); db != nil {
		if err := faultCatalogStore(db, material, p); err != nil {
			log.Printf("Fault catalog %s: storing failed: %v\n", material, err)
		}
	}
	faultCatalogMu.Lock()
	faultCatalogProducts[material] = p
	faultCatalogMu.Unlock()
}

func faultCatalogStore(db *sql.DB, material string, p *faultCatalogProduct) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if p.Status == http.StatusOK {
		if _, err := tx.Exec(`DELETE FROM fault_catalog WHERE material_number = ? AND language = ?`, material, faultCatalogLanguage); err != nil {
			return err
		}
		for _, e := range p.Codes {
			causes, _ := json.Marshal(e.Causes)
			if _, err := tx.Exec(`INSERT INTO fault_catalog (material_number, language, code, title, system_behaviour, causes) VALUES (?, ?, ?, ?, ?, ?)`,
				material, faultCatalogLanguage, e.Code, e.Title, e.SystemBehaviour, string(causes)); err != nil {
				return err
			}
		}
	}
	if _, err := tx.Exec(`INSERT INTO fault_catalog_products (material_number, language, fetched_at, status, code_count) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(material_number, language) DO UPDATE SET fetched_at = excluded.fetched_at, status = excluded.status, code_count = excluded.code_count`,
		material, faultCatalogLanguage, p.FetchedAt.UTC().Format(time.RFC3339), p.Status, len(p.Codes)); err != nil {
		return err
	}
	return tx.Commit()
}

// --- Text ---

var htmlTagPattern = regexp.MustCompile(`(?s)<(/?)([a-zA-Z][a-zA-Z0-9]*)[^>]*>|<!--.*?-->`)

// htmlToPlainText turns the small HTML of the database (p, ul, ol, li, br) into text with line breaks,
// "• " for bullets and "1. " for numbered steps. All other markup is dropped.
func htmlToPlainText(s string) string {
	if !strings.Contains(s, "<") {
		return strings.TrimSpace(html.UnescapeString(s))
	}
	var b strings.Builder
	var lists []int // 0 = bullets, otherwise the next number
	last := 0
	for _, m := range htmlTagPattern.FindAllStringSubmatchIndex(s, -1) {
		b.WriteString(s[last:m[0]])
		last = m[1]
		if m[4] < 0 { // Comment
			continue
		}
		closing := m[3] > m[2]
		switch strings.ToLower(s[m[4]:m[5]]) {
		case "p", "div", "br", "titel", "h1", "h2", "h3", "h4":
			b.WriteString("\n")
		case "ul", "ol":
			if closing {
				if len(lists) > 0 {
					lists = lists[:len(lists)-1]
				}
			} else if strings.ToLower(s[m[4]:m[5]]) == "ol" {
				lists = append(lists, 1)
			} else {
				lists = append(lists, 0)
			}
			b.WriteString("\n")
		case "li":
			if closing {
				b.WriteString("\n")
				break
			}
			b.WriteString("\n")
			if n := len(lists); n > 0 && lists[n-1] > 0 {
				b.WriteString(strconv.Itoa(lists[n-1]))
				b.WriteString(". ")
				lists[n-1]++
			} else {
				b.WriteString("• ")
			}
		}
	}
	b.WriteString(s[last:])

	// A paragraph inside a list item breaks the line after the bullet: join them again
	var lines []string
	marker := ""
	for line := range strings.SplitSeq(html.UnescapeString(b.String()), "\n") {
		if line = strings.Join(strings.Fields(line), " "); line == "" {
			continue
		}
		if listMarkerPattern.MatchString(line) {
			marker = line + " "
			continue
		}
		lines = append(lines, marker+line)
		marker = ""
	}
	return strings.Join(lines, "\n")
}

var listMarkerPattern = regexp.MustCompile(`^(•|\d+\.)$`)

func firstLine(s string) string {
	line, _, _ := strings.Cut(s, "\n")
	return strings.TrimPrefix(line, "• ")
}

// --- HTTP ---

// faultCodesHandler handles GET /api/fault-codes?gatewaySerial=…&deviceId=…&codes=F.160,A.11
// with our own description of each code and, if known for this device, the entry of the official database.
func faultCodesHandler(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	gatewaySerial, deviceID := q.Get("gatewaySerial"), q.Get("deviceId")
	if deviceID == "" {
		deviceID = "0"
	}
	var codes []string
	for c := range strings.SplitSeq(q.Get("codes"), ",") {
		if c = strings.ToUpper(strings.TrimSpace(c)); c != "" && len(c) <= 16 && len(codes) < faultCatalogMaxCodes {
			codes = append(codes, c)
		}
	}

	material := ""
	if gatewaySerial != "" {
		material = faultCatalogMaterial(gatewaySerial, deviceID)
	}
	state := "unknown-device" // No serial seen for this device yet
	var product *faultCatalogProduct
	if material != "" {
		if product = faultCatalogProductFor(material); product == nil {
			state = "pending"
		} else if product.Status == http.StatusOK {
			state = "ready"
		} else if product.Status == http.StatusNotFound {
			state = "not-listed"
		} else {
			state = "error"
		}
	}

	out := map[string]any{}
	for _, code := range codes {
		entry := map[string]any{"category": getCodeCategory(code), "severity": getSeverity(code)}
		if desc, ok := knownCodeDescription(code); ok {
			entry["description"] = desc
		}
		if product != nil {
			if e, ok := product.Codes[code]; ok {
				entry["official"] = e
			}
		}
		out[code] = entry
	}
	resp := map[string]any{"success": true, "catalog": state, "codes": out}
	if material != "" {
		resp["materialNumber"] = material
	}
	if product != nil && !product.FetchedAt.IsZero() {
		resp["fetchedAt"] = product.FetchedAt.UTC().Format(time.RFC3339)
	}
	writeJSON(w, resp)
}

// knownCodeDescription returns the description of error_codes.go, without the "unknown" fallback text
func knownCodeDescription(code string) (string, bool) {
	desc := getErrorDescription(code)
	if desc == "" || desc == strings.ToUpper(strings.TrimSpace(code)) || strings.Contains(desc, "Unbekannter") {
		return "", false
	}
	return desc, true
}

// officialCodeTitle returns the title of a code in the official database, for events whose code we don't know
func officialCodeTitle(gatewaySerial, deviceID, code string) string {
	if e := faultCatalogLookup(gatewaySerial, deviceID, code); e != nil && e.Title != "" {
		return fmt.Sprintf("%s - %s", strings.ToUpper(strings.TrimSpace(code)), e.Title)
	}
	return ""
}
