package main

import (
	"fmt"
	"log"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

// Viessmann limits the API per account: 120 calls in 10 minutes and 1450 in 24 hours. ViCockpit counts its own
// calls per account and stops a little below these limits. Other programs that use the same account, e.g. Home
// Assistant, count against the same quota, but ViCockpit cannot see their calls.
var (
	apiLimit10Min = 110  // Conservative limit (120 - buffer)
	apiLimit24Hr  = 1400 // Conservative limit (1450 - buffer)

	apiCallsMutex sync.Mutex
	apiCallLog    []apiCall // calls of the last 24 hours, oldest first
)

// apiCall is one request to the Viessmann API. installation is empty for a request about no single installation
// (the list of installations); such a call is counted for every account.
type apiCall struct {
	at           time.Time
	installation string
}

var installationInPath = regexp.MustCompile(`/installations/(\d+)`)

// trackAPICall records a request for the quota. Logins at the identity service (iam.…) are not calls of the API
// and are not counted.
func trackAPICall(rawURL string) {
	installation := ""
	if u, err := url.Parse(rawURL); err == nil {
		if strings.HasPrefix(u.Host, "iam.") {
			return
		}
		if m := installationInPath.FindStringSubmatch(u.Path); m != nil {
			installation = m[1]
		}
	}
	apiCallsMutex.Lock()
	defer apiCallsMutex.Unlock()
	now := time.Now()
	pruneAPICalls(now)
	apiCallLog = append(apiCallLog, apiCall{at: now, installation: installation})
}

// pruneAPICalls drops the calls older than 24 hours; apiCallsMutex must be held
func pruneAPICalls(now time.Time) {
	cutoff := now.Add(-24 * time.Hour)
	i := 0
	for i < len(apiCallLog) && !apiCallLog[i].at.After(cutoff) {
		i++
	}
	apiCallLog = apiCallLog[i:]
}

// countAPICalls returns the calls of the last 10 minutes and 24 hours about the given installations or about no
// installation; with installations nil, all calls. apiCallsMutex must be held.
func countAPICalls(now time.Time, installations map[string]bool) (int, int) {
	cutoff := now.Add(-10 * time.Minute)
	n10, n24 := 0, 0
	for _, c := range apiCallLog {
		if installations != nil && c.installation != "" && !installations[c.installation] {
			continue
		}
		n24++
		if c.at.After(cutoff) {
			n10++
		}
	}
	return n10, n24
}

// quotaInstallations returns the installations of the account that installationID belongs to: they share one quota
func quotaInstallations(installationID string) map[string]bool {
	set := map[string]bool{installationID: true}
	accountsMutex.RLock()
	defer accountsMutex.RUnlock()
	for _, token := range accountTokens {
		if slices.Contains(token.InstallationIDs, installationID) {
			for _, id := range token.InstallationIDs {
				set[id] = true
			}
			break
		}
	}
	return set
}

// checkAPIRateLimit reports whether the account of the installation may still make a call
func checkAPIRateLimit(installationID string) bool {
	installations := quotaInstallations(installationID)
	apiCallsMutex.Lock()
	defer apiCallsMutex.Unlock()
	now := time.Now()
	pruneAPICalls(now)
	n10, n24 := countAPICalls(now, installations)
	if n10 >= apiLimit10Min {
		log.Printf("WARNING: API rate limit reached for the account of installation %s (10-minute window): %d/%d", installationID, n10, apiLimit10Min)
		return false
	}
	if n24 >= apiLimit24Hr {
		log.Printf("WARNING: API rate limit reached for the account of installation %s (24-hour window): %d/%d", installationID, n24, apiLimit24Hr)
		return false
	}
	return true
}

// getAPIUsage returns the calls of all accounts together in the last 10 minutes and 24 hours
func getAPIUsage() (int, int) {
	apiCallsMutex.Lock()
	defer apiCallsMutex.Unlock()
	now := time.Now()
	pruneAPICalls(now)
	return countAPICalls(now, nil)
}

// GetAPIRateLimits returns the limits of one account
func GetAPIRateLimits() (int, int) {
	return apiLimit10Min, apiLimit24Hr
}

// APIAccountUsage is the use of the quota of one account
type APIAccountUsage struct {
	Name       string `json:"name"`
	Devices    int    `json:"devices"` // devices the recording fetches in each run
	Usage10Min int    `json:"usage_10min"`
	Usage24Hr  int    `json:"usage_24hr"`
}

// accountsAPIUsage returns the use of the quota of each active account
func accountsAPIUsage() []APIAccountUsage {
	accounts, err := GetActiveAccounts()
	if err != nil {
		return nil
	}
	usage := make([]APIAccountUsage, 0, len(accounts))
	for _, account := range accounts {
		installations := map[string]bool{}
		devices := 0
		accountsMutex.RLock()
		if token := accountTokens[account.ID]; token != nil {
			for _, id := range token.InstallationIDs {
				installations[id] = true
				if installation := token.Installations[id]; installation != nil {
					for _, gateway := range installation.Gateways {
						for _, device := range gateway.Devices {
							if shouldCollectTemperatureDevice(device) {
								devices++
							}
						}
					}
				}
			}
		}
		accountsMutex.RUnlock()

		apiCallsMutex.Lock()
		now := time.Now()
		pruneAPICalls(now)
		n10, n24 := countAPICalls(now, installations)
		apiCallsMutex.Unlock()

		name := account.Name
		if name == "" {
			name = "Konto"
		}
		usage = append(usage, APIAccountUsage{Name: name, Devices: devices, Usage10Min: n10, Usage24Hr: n24})
	}
	slices.SortStableFunc(usage, func(a, b APIAccountUsage) int {
		return strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	return usage
}

// apiUsageSummary describes the use of each account for the log
func apiUsageSummary() string {
	parts := []string{}
	for _, a := range accountsAPIUsage() {
		parts = append(parts, fmt.Sprintf("%s %d/10min %d/24hr", a.Name, a.Usage10Min, a.Usage24Hr))
	}
	return strings.Join(parts, ", ")
}
