package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
)

// Announced maintenance of the Viessmann cloud, from the public status page of the API (no token, not counted
// against the daily limit). A maintenance that starts within maintenanceLead or is running appears as a
// maintenance notice in the banner of the notices, next to those of scripts, and disappears when it is over.
// It can be switched off under Konten & Daten.

const (
	maintenanceURL      = "https://api.viessmann-climatesolutions.com/status/v1/maintenances"
	maintenanceInterval = time.Hour
	maintenanceLead     = 48 * time.Hour
	maintenanceScriptID = "system:viessmann-status" // Owner of the notices in script_warnings
)

type statusMaintenance struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	Status         string `json:"status"`
	ScheduledFor   string `json:"scheduled_for"`
	ScheduledUntil string `json:"scheduled_until"`
	Shortlink      string `json:"shortlink"`
	Components     []struct {
		Name string `json:"name"`
	} `json:"components"`
}

// MaintenanceInfo is a maintenance as the settings page shows it
type MaintenanceInfo struct {
	ID         string    `json:"id"`
	Name       string    `json:"name"`
	Status     string    `json:"status"`
	From       time.Time `json:"from"`
	Until      time.Time `json:"until,omitzero"`
	Components []string  `json:"components,omitempty"`
	Link       string    `json:"link,omitempty"`
	Running    bool      `json:"running"`
	Notice     bool      `json:"notice"` // Near enough to be shown as a notice
}

var (
	maintenanceMu        sync.Mutex
	maintenanceLast      []MaintenanceInfo
	maintenanceCheckedAt time.Time
	maintenanceError     string
	maintenanceTrigger   = make(chan struct{}, 1)
	maintenanceClient    = &http.Client{Timeout: 30 * time.Second}
)

// StartMaintenanceWatch checks the status page hourly and on demand (switched on, settings page)
func StartMaintenanceWatch(ctx context.Context) {
	go func() {
		ticker := time.NewTicker(maintenanceInterval)
		defer ticker.Stop()
		for {
			maintenanceCheck(ctx)
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			case <-maintenanceTrigger:
			}
		}
	}()
}

func maintenanceCheckSoon() {
	select {
	case maintenanceTrigger <- struct{}{}:
	default:
	}
}

func maintenanceCheck(ctx context.Context) {
	if !maintenanceNoticesEnabled() {
		maintenanceMu.Lock()
		maintenanceLast, maintenanceCheckedAt, maintenanceError = nil, time.Time{}, ""
		maintenanceMu.Unlock()
		maintenanceSetNotices(map[string]string{})
		return
	}

	list, err := fetchMaintenances(ctx)
	now := time.Now()
	maintenanceMu.Lock()
	maintenanceCheckedAt = now
	if err != nil {
		maintenanceError = err.Error()
		maintenanceMu.Unlock()
		log.Printf("Viessmann status page: %v\n", err)
		return // Keep the notices of the last good check
	}
	maintenanceError = ""
	maintenanceMu.Unlock()

	var infos []MaintenanceInfo
	notices := map[string]string{}
	for _, m := range list {
		info, ok := maintenanceInfo(m, now)
		if !ok {
			continue
		}
		infos = append(infos, info)
		if info.Notice {
			notices["maintenance-"+info.ID] = maintenanceMessage(info)
		}
	}
	slices.SortFunc(infos, func(a, b MaintenanceInfo) int { return a.From.Compare(b.From) })
	maintenanceMu.Lock()
	maintenanceLast = infos
	maintenanceMu.Unlock()
	maintenanceSetNotices(notices)
}

func fetchMaintenances(ctx context.Context) ([]statusMaintenance, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", maintenanceURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	resp, err := maintenanceClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("status %d", resp.StatusCode)
	}
	var list []statusMaintenance
	if err := json.NewDecoder(io.LimitReader(resp.Body, 5<<20)).Decode(&list); err != nil {
		return nil, err
	}
	return list, nil
}

// maintenanceInfo reads a maintenance; false if it is over, finished or has no start
func maintenanceInfo(m statusMaintenance, now time.Time) (MaintenanceInfo, bool) {
	info := MaintenanceInfo{ID: m.ID, Name: strings.TrimSpace(m.Name), Status: m.Status}
	from, err := time.Parse(time.RFC3339, m.ScheduledFor)
	if err != nil || m.ID == "" {
		return info, false
	}
	info.From = from
	if until, err := time.Parse(time.RFC3339, m.ScheduledUntil); err == nil && until.After(from) {
		info.Until = until
	}
	switch m.Status {
	case "completed", "resolved", "postmortem":
		return info, false
	}
	if !info.Until.IsZero() && !info.Until.After(now) {
		return info, false
	}
	for _, c := range m.Components {
		if name := strings.TrimSpace(c.Name); name != "" && !slices.Contains(info.Components, name) {
			info.Components = append(info.Components, name)
		}
	}
	if strings.HasPrefix(m.Shortlink, "https://") {
		info.Link = m.Shortlink
	}
	info.Running = m.Status == "in_progress" || m.Status == "verifying" || !from.After(now)
	info.Notice = info.Running || from.Sub(now) <= maintenanceLead
	return info, true
}

var germanWeekdays = []string{"So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"}

func maintenanceWhen(t time.Time) string {
	t = t.In(time.Local)
	return fmt.Sprintf("%s %s", germanWeekdays[t.Weekday()], t.Format("02.01. 15:04"))
}

func maintenanceMessage(info MaintenanceInfo) string {
	lead := "Viessmann kündigt eine Wartung der Cloud an"
	if info.Running {
		lead = "Viessmann wartet gerade die Cloud"
	}
	if info.Name != "" {
		lead += ": „" + info.Name + "“"
	}
	var when string
	switch {
	case info.Running && !info.Until.IsZero():
		when = "bis " + maintenanceWhen(info.Until)
	case info.Running:
		when = "seit " + maintenanceWhen(info.From)
	case !info.Until.IsZero() && info.Until.Sub(info.From) < 24*time.Hour:
		when = maintenanceWhen(info.From) + " bis " + info.Until.In(time.Local).Format("15:04")
	case !info.Until.IsZero():
		when = maintenanceWhen(info.From) + " bis " + maintenanceWhen(info.Until)
	default:
		when = "ab " + maintenanceWhen(info.From)
	}
	affected := ""
	if len(info.Components) > 0 {
		affected = " (betrifft " + strings.Join(info.Components, ", ") + ")"
	}
	return fmt.Sprintf("%s, %s Uhr%s. In dieser Zeit können Abrufe und Schaltbefehle ausfallen.", lead, when, affected)
}

// maintenanceSetNotices makes the notices of the status page those in want (id -> message).
// Only into a database that is already open: a notice is no reason to create one.
func maintenanceSetNotices(want map[string]string) {
	dbMutex.RLock()
	open := dbInitialized && eventDB != nil
	dbMutex.RUnlock()
	if !open {
		return
	}
	if err := scriptsEnsureTables(); err != nil {
		log.Printf("Viessmann status page: %v\n", err)
		return
	}
	rows, err := eventDB.Query(`SELECT warning_id FROM script_warnings WHERE script_id = ?`, maintenanceScriptID)
	if err != nil {
		log.Printf("Viessmann status page: %v\n", err)
		return
	}
	var existing []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			existing = append(existing, id)
		}
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		log.Printf("Viessmann status page: %v\n", err)
		return
	}
	for _, id := range existing {
		if _, ok := want[id]; !ok {
			eventDB.Exec(`DELETE FROM script_warnings WHERE script_id = ? AND warning_id = ?`, maintenanceScriptID, id)
		}
	}
	now := time.Now().UTC().Format(time.RFC3339)
	for id, message := range want {
		// Same statement as setWarning: a hidden notice stays hidden while its level doesn't change
		if _, err := eventDB.Exec(`INSERT INTO script_warnings (script_id, warning_id, level, message, dismissed, created_at, updated_at)
			VALUES (?, ?, 'maintenance', ?, 0, ?, ?)
			ON CONFLICT(script_id, warning_id) DO UPDATE SET message = excluded.message,
				updated_at = CASE WHEN message = excluded.message THEN updated_at ELSE excluded.updated_at END`,
			maintenanceScriptID, id, message, now, now); err != nil {
			log.Printf("Viessmann status page: %v\n", err)
		}
	}
}

// --- HTTP ---

// maintenanceHandler handles GET /api/maintenance: setting, last check and the known maintenances,
// and POST /api/maintenance {"enabled": bool} to switch the notices
func maintenanceHandler(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
	case http.MethodPost:
		var req struct {
			Enabled *bool `json:"enabled"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Enabled == nil {
			writeJSON(w, map[string]any{"success": false, "error": "enabled fehlt"})
			return
		}
		if err := setMaintenanceNoticesEnabled(*req.Enabled); err != nil {
			writeJSON(w, map[string]any{"success": false, "error": err.Error()})
			return
		}
		maintenanceCheckSoon()
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	maintenanceMu.Lock()
	resp := map[string]any{
		"success":      true,
		"enabled":      maintenanceNoticesEnabled(),
		"maintenances": append([]MaintenanceInfo{}, maintenanceLast...),
		"leadHours":    int(maintenanceLead.Hours()),
	}
	if !maintenanceCheckedAt.IsZero() {
		resp["checkedAt"] = maintenanceCheckedAt.UTC().Format(time.RFC3339)
	}
	if maintenanceError != "" {
		resp["error"] = maintenanceError
	}
	maintenanceMu.Unlock()
	writeJSON(w, resp)
}
