package main

import (
	"testing"
	"time"
)

// withAPICalls runs f with an empty call log and the given accounts, and restores both afterwards
func withAPICalls(t *testing.T, tokens map[string]*AccountToken, f func()) {
	t.Helper()
	apiCallsMutex.Lock()
	savedLog := apiCallLog
	apiCallLog = nil
	apiCallsMutex.Unlock()
	accountsMutex.Lock()
	savedTokens := accountTokens
	accountTokens = tokens
	accountsMutex.Unlock()
	defer func() {
		apiCallsMutex.Lock()
		apiCallLog = savedLog
		apiCallsMutex.Unlock()
		accountsMutex.Lock()
		accountTokens = savedTokens
		accountsMutex.Unlock()
	}()
	f()
}

func TestAPIQuotaPerAccount(t *testing.T) {
	tokens := map[string]*AccountToken{
		"a": {InstallationIDs: []string{"100", "101"}},
		"b": {InstallationIDs: []string{"200"}},
	}
	withAPICalls(t, tokens, func() {
		base := "https://api.viessmann-climatesolutions.com/iot/v2"
		for range 3 {
			trackAPICall(base + "/features/installations/100/gateways/7/devices/0/features?includeDeviceFeatures=true")
		}
		trackAPICall(base + "/events-history/installations/101/events")
		trackAPICall(base + "/features/installations/200/gateways/8/devices/0/features")
		trackAPICall(base + "/equipment/installations?includeGateways=true")            // no installation: counts for both
		trackAPICall("https://iam.viessmann-climatesolutions.com/idp/v3/token")         // login: not counted
		trackAPICall("https://iam.viessmann-climatesolutions.com/idp/v3/authorize?x=1") // login: not counted

		apiCallsMutex.Lock()
		now := time.Now()
		_, a := countAPICalls(now, quotaInstallations("100"))
		_, b := countAPICalls(now, quotaInstallations("200"))
		_, unknown := countAPICalls(now, quotaInstallations("999"))
		_, all := countAPICalls(now, nil)
		apiCallsMutex.Unlock()

		if a != 5 || b != 2 || unknown != 1 || all != 6 {
			t.Errorf("account a %d (want 5), b %d (want 2), unknown installation %d (want 1), all %d (want 6)", a, b, unknown, all)
		}
	})
}

func TestAPIQuotaLimitAndPrune(t *testing.T) {
	tokens := map[string]*AccountToken{"a": {InstallationIDs: []string{"100"}}, "b": {InstallationIDs: []string{"200"}}}
	withAPICalls(t, tokens, func() {
		now := time.Now()
		apiCallsMutex.Lock()
		apiCallLog = append(apiCallLog, apiCall{at: now.Add(-25 * time.Hour), installation: "100"}) // too old
		for range apiLimit24Hr {
			apiCallLog = append(apiCallLog, apiCall{at: now.Add(-time.Hour), installation: "100"})
		}
		apiCallsMutex.Unlock()

		if checkAPIRateLimit("100") {
			t.Error("account a is at its daily limit and must stop")
		}
		if !checkAPIRateLimit("200") {
			t.Error("account b has its own quota and must go on")
		}
		apiCallsMutex.Lock()
		n := len(apiCallLog)
		apiCallsMutex.Unlock()
		if n != apiLimit24Hr {
			t.Errorf("call log has %d entries, want %d after dropping the call older than 24 hours", n, apiLimit24Hr)
		}
	})
}

func TestRecordingCacheDuration(t *testing.T) {
	for interval, want := range map[int]time.Duration{
		1:  30 * time.Second,
		5:  150 * time.Second,
		10: 5 * time.Minute,
		15: 5 * time.Minute,
	} {
		got := recordingCacheDuration(interval)
		if got != want {
			t.Errorf("interval %d min: cache %v, want %v", interval, got, want)
		}
		if got >= time.Duration(interval)*time.Minute {
			t.Errorf("interval %d min: cache %v would hand a snapshot the features of the previous one", interval, got)
		}
	}
}

func TestDeviceBackoff(t *testing.T) {
	deviceFailuresMu.Lock()
	saved := deviceFailures
	deviceFailures = map[string]*deviceBackoff{}
	deviceFailuresMu.Unlock()
	defer func() {
		deviceFailuresMu.Lock()
		deviceFailures = saved
		deviceFailuresMu.Unlock()
	}()

	// One run every 5 minutes, the device never answers: which runs fetch it?
	const key = "1:2:0"
	tried := []int{}
	for run := range 60 {
		if skipFailingDevice(key) {
			continue
		}
		tried = append(tried, run)
		noteDeviceResult(key, false, 5)
	}
	want := []int{0, 1, 3, 7, 15, 27, 39, 51}
	if len(tried) != len(want) {
		t.Fatalf("tried in runs %v, want %v", tried, want)
	}
	for i := range want {
		if tried[i] != want[i] {
			t.Fatalf("tried in runs %v, want %v", tried, want)
		}
	}

	// Once it answers again, it is fetched in every run
	noteDeviceResult(key, true, 5)
	if skipFailingDevice(key) {
		t.Error("a device that answered again must not be left out")
	}

	// With one run per hour or less often, nothing is left out
	noteDeviceResult(key, false, 60)
	noteDeviceResult(key, false, 60)
	if skipFailingDevice(key) {
		t.Error("at an interval of an hour a failing device must still be tried in every run")
	}
}
