package main

import (
	"strings"
	"testing"
	"time"
)

func TestMaintenanceInfo(t *testing.T) {
	now := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	m := func(status, from, until string) statusMaintenance {
		s := statusMaintenance{ID: "abc", Name: "Planned maintenance", Status: status, ScheduledFor: from, ScheduledUntil: until}
		s.Components = append(s.Components, struct {
			Name string `json:"name"`
		}{Name: "ViCare"})
		return s
	}

	if _, ok := maintenanceInfo(m("completed", "2026-12-16T10:00:00Z", "2026-12-16T14:00:00Z"), now); ok {
		t.Error("completed maintenance must be dropped")
	}
	if _, ok := maintenanceInfo(m("scheduled", "2026-12-15T10:00:00Z", "2026-12-15T14:00:00Z"), now); ok {
		t.Error("maintenance in the past must be dropped")
	}
	far, ok := maintenanceInfo(m("scheduled", "2026-12-20T02:00:00Z", "2026-12-20T04:00:00Z"), now)
	if !ok || far.Notice || far.Running {
		t.Errorf("maintenance in 4 days: ok=%v notice=%v running=%v, want listed without notice", ok, far.Notice, far.Running)
	}
	near, ok := maintenanceInfo(m("scheduled", "2026-12-17T02:00:00Z", "2026-12-17T04:00:00Z"), now)
	if !ok || !near.Notice || near.Running {
		t.Errorf("maintenance tomorrow: ok=%v notice=%v running=%v, want a notice", ok, near.Notice, near.Running)
	}
	msg := maintenanceMessage(near)
	for _, part := range []string{"kündigt", "„Planned maintenance“", " bis ", "Uhr", "betrifft ViCare"} {
		if !strings.Contains(msg, part) {
			t.Errorf("message %q lacks %q", msg, part)
		}
	}
	running, ok := maintenanceInfo(m("in_progress", "2026-12-16T11:00:00Z", "2026-12-16T13:00:00Z"), now)
	if !ok || !running.Running || !strings.Contains(maintenanceMessage(running), "wartet gerade") {
		t.Errorf("running maintenance: ok=%v running=%v message=%q", ok, running.Running, maintenanceMessage(running))
	}
}
