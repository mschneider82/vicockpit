package main

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"math"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// External values: scripts record measurements from other systems (a Shelly power meter, Home Assistant,
// a PV inverter …) with record(name, value[, unit]). They are stored per house, not per Viessmann device,
// so a house without Viessmann devices can use them later as well. The history chart shows them in the
// category "Extern", history("ext:name", minutes, agg) reads them in scripts. They are kept as long as the
// recorded temperature data (retention of the data recording).
//
// requestSnapshot() takes an additional snapshot of the script's device at once, e.g. when an external
// power meter shows that the heat pump starts (#318).

const (
	externalValuesMaxNames = 50              // Different names per house
	externalValueMaxUnit   = 12              // Characters of a unit
	scriptSnapshotMinGap   = 1 * time.Minute // requestSnapshot: at most one snapshot per device and minute
	externalSeriesMaxRows  = 200000          // Rows returned to the chart
)

// Letters (also umlauts), digits, space, _ . - ; shown as series name in the chart
var externalNamePattern = regexp.MustCompile(`^[\p{L}\p{N} _.\-]{1,40}$`)

// ExternalSeries is one recorded external value over time, for the chart
type ExternalSeries struct {
	Name   string       `json:"name"`
	Unit   string       `json:"unit"`
	Points [][2]float64 `json:"points"` // [unix milliseconds, value]
}

func externalValuesTableSQL() string {
	return `
	CREATE TABLE IF NOT EXISTS external_values (
		house_id TEXT NOT NULL,   -- installation ID of the house
		name TEXT NOT NULL,
		timestamp TEXT NOT NULL,  -- RFC 3339, UTC
		value REAL NOT NULL,
		unit TEXT NOT NULL DEFAULT ''
	);
	CREATE INDEX IF NOT EXISTS idx_external_values ON external_values(house_id, name, timestamp);
	`
}

// externalNumber accepts numbers, numeric text (Home Assistant states are text, also with a decimal
// comma) and true/false as 1/0
func externalNumber(v any) (float64, bool) {
	switch x := v.(type) {
	case bool:
		if x {
			return 1, true
		}
		return 0, true
	case string:
		f, err := strconv.ParseFloat(strings.Replace(strings.TrimSpace(x), ",", ".", 1), 64)
		return f, err == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
	default:
		f, ok := toFloat(v)
		return f, ok && !math.IsNaN(f) && !math.IsInf(f, 0)
	}
}

// saveExternalValueUnlimited stores one value without the limit of names (room histories, limited by the rooms)
func saveExternalValueUnlimited(db *sql.DB, houseID, name, unit string, value float64, at time.Time) error {
	dbMutex.Lock()
	defer dbMutex.Unlock()
	_, err := db.Exec(`INSERT INTO external_values (house_id, name, timestamp, value, unit) VALUES (?, ?, ?, ?, ?)`,
		houseID, name, at.UTC().Format(time.RFC3339), value, unit)
	return err
}

// saveExternalValue stores one value; a new name is refused when the house already has the maximum.
// Room histories ("Raum: …") don't count.
func saveExternalValue(db *sql.DB, houseID, name, unit string, value float64, at time.Time) error {
	dbMutex.Lock() // Like the other writers; also keeps the name limit exact for parallel runs
	defer dbMutex.Unlock()
	var known int
	err := db.QueryRow(`SELECT COUNT(*) FROM (SELECT 1 FROM external_values WHERE house_id = ? AND name = ? LIMIT 1)`, houseID, name).Scan(&known)
	if err != nil {
		return err
	}
	if known == 0 {
		var names int
		if err := db.QueryRow(`SELECT COUNT(DISTINCT name) FROM external_values WHERE house_id = ? AND name NOT LIKE 'Raum: %'`, houseID).Scan(&names); err != nil {
			return err
		}
		if names >= externalValuesMaxNames {
			return fmt.Errorf("höchstens %d verschiedene Namen pro Haus", externalValuesMaxNames)
		}
	}
	_, err = db.Exec(`INSERT INTO external_values (house_id, name, timestamp, value, unit) VALUES (?, ?, ?, ?, ?)`,
		houseID, name, at.UTC().Format(time.RFC3339), value, unit)
	return err
}

// medianOf returns the middle value (mean of the two middle ones for an even count), nil without values
func medianOf(values []float64) any {
	if len(values) == 0 {
		return nil
	}
	sort.Float64s(values)
	mid := len(values) / 2
	if len(values)%2 == 1 {
		return values[mid]
	}
	return (values[mid-1] + values[mid]) / 2
}

// scriptExternalHistory is history("ext:name", minutes, agg)
// externalEnergyMaxStep: a value counts until the next one, but at most this long, so a meter that
// didn't answer for an hour doesn't add an hour of its last power
const externalEnergyMaxStep = 15 * time.Minute

// externalEnergy integrates a power series (W or kW) to kWh between since and now. Each value holds until
// the next one (scripts may record only on changes), at most externalEnergyMaxStep; the last one until now.
// The same rule is in energyToday() of vc-overview.js.
func externalEnergy(ctx context.Context, db *sql.DB, houseID, name string, since, now time.Time) (any, error) {
	rows, err := db.QueryContext(ctx, `SELECT timestamp, value, unit FROM external_values
		WHERE house_id = ? AND name = ? AND timestamp >= ? AND timestamp <= ? ORDER BY timestamp`,
		houseID, name, since.UTC().Format(time.RFC3339), now.UTC().Format(time.RFC3339))
	if err != nil {
		return nil, nil // No table yet
	}
	defer rows.Close()
	type point struct {
		at time.Time
		kw float64
	}
	var points []point
	for rows.Next() {
		var ts string
		var value float64
		var unit sql.NullString
		if rows.Scan(&ts, &value, &unit) != nil {
			continue
		}
		at, err := time.Parse(time.RFC3339, ts)
		if err != nil {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(unit.String)) {
		case "w":
			value /= 1000
		case "kw":
		default:
			return nil, fmt.Errorf("kwh braucht Werte in W oder kW, %s hat die Einheit %q", name, unit.String)
		}
		points = append(points, point{at, value})
	}
	if len(points) == 0 {
		return nil, nil
	}
	var kwh float64
	for i, p := range points {
		end := now
		if i+1 < len(points) {
			end = points[i+1].at
		}
		step := min(end.Sub(p.at), externalEnergyMaxStep)
		if step > 0 {
			kwh += p.kw * step.Hours()
		}
	}
	return math.Round(kwh*1000) / 1000, nil
}

func scriptExternalHistory(ctx context.Context, db *sql.DB, houseID, name, agg, since string, now time.Time) (any, error) {
	where := "FROM external_values WHERE house_id = ? AND name = ? AND timestamp >= ?"
	var query string
	switch agg {
	case "kwh":
		start, err := time.Parse(time.RFC3339, since)
		if err != nil {
			return nil, err
		}
		return externalEnergy(ctx, db, houseID, name, start, now)
	case "avg", "min", "max", "sum", "count":
		query = fmt.Sprintf("SELECT %s(value) %s", strings.ToUpper(agg), where)
	case "last":
		query = "SELECT value " + where + " ORDER BY timestamp DESC LIMIT 1"
	case "median":
		rows, err := db.QueryContext(ctx, "SELECT value "+where, houseID, name, since)
		if err != nil {
			return nil, nil // No data (or no table yet)
		}
		defer rows.Close()
		var values []float64
		for rows.Next() {
			var v float64
			if rows.Scan(&v) == nil {
				values = append(values, v)
			}
		}
		return medianOf(values), nil
	default:
		return nil, fmt.Errorf("agg muss avg, min, max, sum, count, last, median oder kwh sein")
	}
	var v any
	if err := db.QueryRowContext(ctx, query, houseID, name, since).Scan(&v); err != nil {
		return nil, nil
	}
	return v, nil
}

// record(name, value[, unit])
func (rc *scriptRun) record(args []any) (any, error) {
	name, err := argStr(args, 0, "name")
	if err != nil {
		return nil, err
	}
	name = strings.TrimSpace(name)
	if !externalNamePattern.MatchString(name) {
		return nil, fmt.Errorf("name: 1 bis 40 Zeichen aus Buchstaben, Ziffern, Leerzeichen, _ . -")
	}
	if len(args) < 2 {
		return nil, fmt.Errorf("Parameter value fehlt")
	}
	unit := ""
	if len(args) > 2 {
		if unit, err = argStr(args, 2, "unit"); err != nil {
			return nil, err
		}
		unit = strings.TrimSpace(unit)
		if len([]rune(unit)) > externalValueMaxUnit {
			return nil, fmt.Errorf("unit ist zu lang (max. %d Zeichen)", externalValueMaxUnit)
		}
	}
	// A failed httpGet gives nil: nothing to record, the script goes on
	if args[1] == nil {
		rc.logs = append(rc.logs, fmt.Sprintf("record(%q): kein Wert, nichts aufgezeichnet", name))
		return nil, nil
	}
	value, ok := externalNumber(args[1])
	if _, text := args[1].(string); !ok && text {
		// Home Assistant reports "unavailable" or "unknown" while a sensor is away
		rc.logs = append(rc.logs, fmt.Sprintf("record(%q): %q ist keine Zahl, nichts aufgezeichnet", name, args[1]))
		return nil, nil
	}
	if !ok {
		return nil, fmt.Errorf("value muss eine Zahl sein, nicht %v", args[1])
	}
	if rc.dryRun {
		rc.logs = append(rc.logs, fmt.Sprintf("Testlauf: würde %s = %v %s aufzeichnen", name, value, unit))
		return value, nil
	}
	settings, err := GetTemperatureLogSettings()
	if err != nil {
		return nil, err
	}
	if !settings.Enabled {
		return nil, fmt.Errorf("die Datenaufzeichnung ist aus (Einstellungen, Datenaufzeichnung)")
	}
	if err := scriptsEnsureTables(); err != nil {
		return nil, err
	}
	if err := saveExternalValue(eventDB, rc.device.InstallationID, name, unit, value, rc.now); err != nil {
		return nil, err
	}
	return value, nil
}

var errNoViessmannDevice = fmt.Errorf("dieses Skript gehört zu einem Haus ohne Viessmann-Gerät, dort gibt es keine Werte und Aktionen der Heizung")

// lastSnapshotTime returns the time of the latest recorded snapshot of a device (zero without one)
func lastSnapshotTime(db *sql.DB, installationID, gatewayID, deviceID string) time.Time {
	var ts sql.NullString
	db.QueryRow(`SELECT MAX(timestamp) FROM temperature_snapshots WHERE installation_id = ? AND gateway_id = ? AND device_id = ?`,
		installationID, gatewayID, deviceID).Scan(&ts)
	if !ts.Valid {
		return time.Time{}
	}
	t, err := time.Parse(time.RFC3339, ts.String)
	if err != nil {
		return time.Time{}
	}
	return t
}

// requestSnapshot() takes a snapshot of the script's device now, like the data recording does
func (rc *scriptRun) requestSnapshot(args []any) (any, error) {
	a := scriptAction{Function: "requestSnapshot", Args: args}
	defer func() { rc.actions = append(rc.actions, a) }()

	settings, err := GetTemperatureLogSettings()
	if err != nil {
		a.Status, a.Detail = "error", err.Error()
		return false, err
	}
	if !settings.Enabled {
		a.Status, a.Detail = "error", "Datenaufzeichnung ist aus"
		return false, fmt.Errorf("die Datenaufzeichnung ist aus (Einstellungen, Datenaufzeichnung)")
	}
	if err := aiEnsureDatabase(); err != nil {
		a.Status, a.Detail = "error", err.Error()
		return false, err
	}
	d := rc.device
	if d.GatewaySerial == "" {
		a.Status, a.Detail = "error", "Haus ohne Viessmann-Gerät"
		return false, errNoViessmannDevice
	}
	if !lockSnapshot(rc.ctx) { // The recording job may be taking one at the same moment
		a.Status, a.Detail = "error", "eine andere Aufnahme läuft noch"
		return false, nil
	}
	defer unlockSnapshot()
	last := lastSnapshotTime(eventDB, d.InstallationID, d.GatewaySerial, d.DeviceID)
	if !last.IsZero() && rc.now.Sub(last) < scriptSnapshotMinGap {
		a.Status, a.Detail = "recently-done", fmt.Sprintf("letzte Aufnahme vor %s", rc.now.Sub(last).Round(time.Second))
		return false, nil
	}
	if rc.dryRun {
		a.Status, a.Detail = "dry-run", "würde eine Aufnahme speichern"
		return true, nil
	}
	if !checkAPIRateLimit(d.InstallationID) {
		a.Status, a.Detail = "error", "API-Limit erreicht, keine Aufnahme"
		return false, nil
	}
	account, err := GetAccount(d.AccountID)
	if err != nil || account == nil {
		a.Status, a.Detail = "error", "Konto nicht gefunden"
		return false, fmt.Errorf("Konto %s nicht gefunden", d.AccountID)
	}
	token, ok := getValidAccountToken(d.AccountID)
	if !ok {
		a.Status, a.Detail = "error", "Konto nicht angemeldet"
		return false, fmt.Errorf("Konto %s nicht angemeldet", d.AccountID)
	}
	// Fresh values: the cache of the dashboard or a previous run may be minutes old
	features, err := fetchFeaturesWithCustomCache(d.InstallationID, d.GatewaySerial, d.DeviceID, token.AccessToken, 20*time.Second)
	if err != nil {
		a.Status, a.Detail = "error", err.Error()
		return false, err
	}
	snapshot := extractTemperatureSnapshot(features, d.InstallationID, d.GatewaySerial, d.DeviceID, account)
	if snapshot == nil {
		a.Status, a.Detail = "error", "keine Werte"
		return false, nil
	}
	snapshot.SampleInterval = snapshotInterval(last, rc.now, settings.SampleInterval)
	if err := SaveTemperatureSnapshot(snapshot); err != nil {
		a.Status, a.Detail = "error", err.Error()
		return false, err
	}
	rc.features = features
	a.Status, a.Detail = "executed", "Aufnahme gespeichert"
	return true, nil
}

// CleanupOldExternalValues removes external values older than the retention of the data recording
func CleanupOldExternalValues(retentionDays int) error {
	if !dbInitialized || eventDB == nil || retentionDays <= 0 {
		return nil
	}
	var exists int
	eventDB.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'external_values'`).Scan(&exists)
	if exists == 0 {
		return nil
	}
	cutoff := time.Now().AddDate(0, 0, -retentionDays).UTC().Format(time.RFC3339)
	dbMutex.Lock()
	defer dbMutex.Unlock()
	_, err := eventDB.Exec(`DELETE FROM external_values WHERE timestamp < ?`, cutoff)
	return err
}

// getExternalSeries returns the external values of a house in a period, one series per name
func getExternalSeries(db *sql.DB, houseID string, start, end time.Time) ([]ExternalSeries, error) {
	rows, err := db.Query(`SELECT name, unit, timestamp, value FROM external_values
		WHERE house_id = ? AND timestamp >= ? AND timestamp <= ? ORDER BY name, timestamp LIMIT ?`,
		houseID, start.UTC().Format(time.RFC3339), end.UTC().Format(time.RFC3339), externalSeriesMaxRows)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	series := []ExternalSeries{}
	for rows.Next() {
		var name, unit, ts string
		var value float64
		if err := rows.Scan(&name, &unit, &ts, &value); err != nil {
			return nil, err
		}
		t, err := time.Parse(time.RFC3339, ts)
		if err != nil {
			continue
		}
		if len(series) == 0 || series[len(series)-1].Name != name {
			series = append(series, ExternalSeries{Name: name, Points: [][2]float64{}})
		}
		s := &series[len(series)-1]
		if unit != "" {
			s.Unit = unit // The latest unit of a name counts
		}
		s.Points = append(s.Points, [2]float64{float64(t.UnixMilli()), value})
	}
	return series, rows.Err()
}

// externalValuesDataHandler handles GET /api/external-values/data?installationId=…&hours=…
// (or startTime and endTime in RFC 3339, like /api/temperature-log/data)
func externalValuesDataHandler(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	houseID := q.Get("installationId")
	if houseID == "" {
		http.Error(w, "installationId fehlt", http.StatusBadRequest)
		return
	}
	end := time.Now()
	start := end.Add(-24 * time.Hour)
	if s, e := q.Get("startTime"), q.Get("endTime"); s != "" && e != "" {
		st, err1 := time.Parse(time.RFC3339, s)
		et, err2 := time.Parse(time.RFC3339, e)
		if err1 != nil || err2 != nil {
			http.Error(w, "startTime/endTime: RFC 3339 erwartet", http.StatusBadRequest)
			return
		}
		start, end = st, et
	} else if h := q.Get("hours"); h != "" {
		hours, err := strconv.Atoi(h)
		if err != nil || hours < 1 {
			http.Error(w, "hours muss eine positive Zahl sein", http.StatusBadRequest)
			return
		}
		start = end.Add(-time.Duration(hours) * time.Hour)
	}
	if err := scriptsEnsureTables(); err != nil {
		// Without database (data recording never used) there is nothing to show
		writeJSON(w, map[string]any{"success": true, "series": []ExternalSeries{}})
		return
	}
	series, err := getExternalSeries(eventDB, houseID, start, end)
	if err != nil {
		log.Printf("external values: %v", err)
		writeJSON(w, map[string]any{"success": false, "error": err.Error()})
		return
	}
	writeJSON(w, map[string]any{"success": true, "series": series})
}

func scriptRecordFunctions() []scriptFunc {
	return []scriptFunc{
		{Name: "record", Category: "Externe Daten", Sig: "record(name, value[, unit])",
			Desc: "Zeichnet einen Messwert aus einem anderen System für dieses Haus auf (z.B. Stromzähler, PV, Home Assistant, Shelly). " +
				"Er erscheint im Verlauf der Heizungsseite unter „Extern“ und lässt sich mit history(\"ext:name\", …) auswerten. " +
				"value: Zahl, Zahl als Text oder true/false; nil oder Text ohne Zahl (\"unavailable\") zeichnet nichts auf. " +
				"Nicht im Testlauf. Benötigt aktivierte Datenaufzeichnung; Aufbewahrung wie die übrigen Verlaufsdaten.",
			Example: "record(\"wp_leistung\", httpGet(\"http://192.168.1.20/status\", \"total_power\"), \"W\")",
			Impl:    func(rc *scriptRun, args []any) (any, error) { return rc.record(args) }},
		{Name: "requestSnapshot", Category: "Externe Daten", Sig: "requestSnapshot()",
			Desc: "Speichert sofort eine zusätzliche Aufnahme dieses Geräts für den Verlauf, z.B. wenn ein Stromzähler den Start der " +
				"Wärmepumpe zeigt. Höchstens eine Aufnahme pro Minute, kostet einen Viessmann-Abruf und unterbleibt beim API-Limit. " +
				"Gibt true zurück, wenn eine Aufnahme gespeichert wurde.",
			Example: "abs(p - get(\"p\", p)) > 120 ? requestSnapshot() : false",
			Impl:    func(rc *scriptRun, args []any) (any, error) { return rc.requestSnapshot(args) }},
	}
}
