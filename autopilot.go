package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"
)

// Autopilot (Viessmann Cloud API, Autopilot-v2): automatic adjustment of the heating curve (smartHeatingCurve)
// and of the hysteresis (smartHysteresis), switched on in the ViCare app. ViCockpit only reads it.
//
// Every request counts towards the daily limit, so answers are kept for a while; a refusal (no access in the
// plan of the account) or an empty list (no autopilot switched on) even longer, so pages don't ask again and
// again. Reading works with the free plan (checked 16.12.2026: status 200).

const (
	autopilotBaseURL  = "https://api.viessmann-climatesolutions.com/iot/v2/autopilot"
	autopilotCacheOK  = 30 * time.Minute
	autopilotCacheErr = 6 * time.Hour
)

type autopilotAnswer struct {
	Status  int             `json:"status"`
	Data    json.RawMessage `json:"data,omitempty"`
	Error   string          `json:"error,omitempty"`
	Fetched time.Time       `json:"fetched"`
}

var (
	autopilotCache   = map[string]autopilotAnswer{}
	autopilotCacheMu sync.Mutex
)

// accessTokenForInstallation returns the token of the active account that owns the installation
func accessTokenForInstallation(installationID string) (string, error) {
	accounts, err := GetActiveAccounts()
	if err != nil {
		return "", err
	}
	for _, account := range accounts {
		token, err := ensureAccountAuthenticated(account)
		if err != nil {
			continue
		}
		if slices.Contains(token.InstallationIDs, installationID) {
			return token.AccessToken, nil
		}
	}
	return "", fmt.Errorf("kein aktives Konto für Installation %s", installationID)
}

// fetchAutopilot GETs a path below the Autopilot API, from the cache if it is fresh enough
func fetchAutopilot(installationID, path string) autopilotAnswer {
	key := installationID + " " + path
	autopilotCacheMu.Lock()
	cached, ok := autopilotCache[key]
	autopilotCacheMu.Unlock()
	if ok {
		// No access, or no autopilot switched on: that rarely changes
		maxAge := autopilotCacheOK
		if cached.Status != http.StatusOK || strings.TrimSpace(string(cached.Data)) == "[]" {
			maxAge = autopilotCacheErr
		}
		if time.Since(cached.Fetched) < maxAge {
			return cached
		}
	}

	answer := autopilotAnswer{Fetched: time.Now()}
	token, err := accessTokenForInstallation(installationID)
	if err != nil {
		// Not cached: the account may come back after a new login
		answer.Error = err.Error()
		return answer
	}
	req, err := NewRequest("GET", autopilotBaseURL+path, nil)
	if err != nil {
		answer.Error = err.Error()
		return answer
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/json")
	resp, err := viessmannHTTPClient.Do(req)
	if err != nil {
		answer.Error = err.Error()
		return answer
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	answer.Status = resp.StatusCode
	if resp.StatusCode == http.StatusOK {
		var envelope struct {
			Data json.RawMessage `json:"data"`
		}
		if json.Unmarshal(body, &envelope) == nil && len(envelope.Data) > 0 {
			answer.Data = envelope.Data
		} else {
			answer.Data = json.RawMessage(body)
		}
	} else {
		var apiErr struct {
			Message   string `json:"message"`
			ErrorType string `json:"errorType"`
		}
		json.Unmarshal(body, &apiErr)
		answer.Error = strings.TrimSpace(apiErr.ErrorType + " " + apiErr.Message)
		if answer.Error == "" {
			answer.Error = http.StatusText(resp.StatusCode)
		}
		log.Printf("Autopilot %s: status %d %s\n", path, resp.StatusCode, answer.Error)
	}

	autopilotCacheMu.Lock()
	autopilotCache[key] = answer
	autopilotCacheMu.Unlock()
	return answer
}

// autopilotHandler handles GET /api/autopilot?installationId=…: the statuses of all autopilot functions
func autopilotHandler(w http.ResponseWriter, r *http.Request) {
	installationID := r.URL.Query().Get("installationId")
	if installationID == "" {
		writeJSON(w, map[string]any{"success": false, "error": "installationId fehlt"})
		return
	}
	answer := fetchAutopilot(installationID, "/installations/"+url.PathEscape(installationID))
	writeJSON(w, map[string]any{"success": answer.Status == http.StatusOK, "status": answer.Status,
		"data": answer.Data, "error": answer.Error, "fetched": answer.Fetched})
}
