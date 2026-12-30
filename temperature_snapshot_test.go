package main

import (
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

// TestSnapshotPumpPowerAndSetpoints extracts the #300 (and #295 secondary heat generator, #271 fans) values from features and stores them through the real migrations
func TestSnapshotPumpPowerAndSetpoints(t *testing.T) {
	dbMutex.Lock()
	oldDB, oldInit := eventDB, dbInitialized
	eventDB, dbInitialized = nil, false
	dbMutex.Unlock()
	t.Cleanup(func() {
		dbMutex.Lock()
		if eventDB != nil {
			eventDB.Close()
		}
		eventDB, dbInitialized = oldDB, oldInit
		dbMutex.Unlock()
	})
	if err := InitEventDatabase(filepath.Join(t.TempDir(), "test.db")); err != nil {
		t.Fatal(err)
	}

	features := parseFeatures([]Feature{
		{Feature: "heating.boiler.pumps.internal.target", Properties: value(95.0)},
		{Feature: "heating.boiler.pumps.internal.current", Properties: value(70.0)},
		{Feature: "heating.compressors.0.speed.setpoint", Properties: value(60.4)},
		{Feature: "heating.compressors.0.speed.current", Properties: value(60.1)},
		{Feature: "heating.circuits.0.temperature", Properties: value(47.8)},
		{Feature: "heating.circuits.2.temperature", Properties: value(35.0)},
		{Feature: "heating.secondaryHeatGenerator.temperature.current", Properties: value(55.5)},
		{Feature: "heating.primaryCircuit.fans.0.current", Properties: value(60.0)},
		{Feature: "heating.primaryCircuit.fans.1.current", Properties: value(65.0)},
		// Vitocal 222-S (#323)
		{Feature: "heating.sensors.pressure.hotGas", Properties: value(27.6)},
		{Feature: "heating.sensors.pressure.suctionGas", Properties: value(8.4)},
		{Feature: "heating.compressors.0.sensors.power", Properties: value(27.0)},
		{Feature: "heating.primaryCircuit.sensors.rotation", Properties: value(73.0)},
		// Vitocal 250-A (#333)
		{Feature: "heating.outdoor.defrosting", Properties: map[string]interface{}{"active": map[string]interface{}{"type": "boolean", "value": true}}},
	}, "inst", "gw", "0")
	snapshot := extractTemperatureSnapshot(features, "inst", "gw", "0", &Account{ID: "a", Name: "A"})
	if snapshot == nil {
		t.Fatal("no snapshot extracted")
	}
	if err := SaveTemperatureSnapshot(snapshot); err != nil {
		t.Fatal(err)
	}

	got, err := GetTemperatureSnapshots("inst", "gw", "0", time.Now().Add(-time.Hour), time.Now().Add(time.Hour), 0)
	if err != nil || len(got) != 1 {
		t.Fatalf("got %d snapshots, err %v", len(got), err)
	}
	s := got[0]
	check := func(name string, v *float64, want float64) {
		t.Helper()
		if v == nil || *v != want {
			t.Errorf("%s = %v, want %v", name, v, want)
		}
	}
	check("internal_pump_target", s.InternalPumpTarget, 95)
	check("internal_pump_current", s.InternalPumpCurrent, 70)
	check("compressor_speed_setpoint", s.CompressorSpeedSetpoint, 60.4)
	check("compressor_speed", s.CompressorSpeed, 60.1)
	check("heating_circuit_0_supply_temp_target", s.HeatingCircuit0SupplyTempTarget, 47.8)
	check("heating_circuit_2_supply_temp_target", s.HeatingCircuit2SupplyTempTarget, 35)
	check("secondary_heat_generator_temperature_current", s.SecondaryHeatGeneratorTemperatureCurrent, 55.5)
	check("fan_0_speed", s.Fan0Speed, 60)
	check("fan_1_speed", s.Fan1Speed, 65)
	check("hot_gas_pressure", s.HotGasPressure, 27.6)
	check("suction_gas_pressure", s.SuctionGasPressure, 8.4)
	check("compressor_load", s.CompressorLoad, 27)
	check("primary_circuit_rotation", s.PrimaryCircuitRotation, 73)
	check("defrosting", s.Defrosting, 1)
	if s.HeatingCircuit1SupplyTempTarget != nil {
		t.Errorf("circuit 1 without value must stay nil, got %v", *s.HeatingCircuit1SupplyTempTarget)
	}

	// #281: no electrical power in the history -> no consumption tile
	if has, err := HasElectricityData("inst", "gw", "0"); err != nil || has {
		t.Fatalf("HasElectricityData without power = %v, %v", has, err)
	}
	// #334: the run times are shown instead, but only of a compressor that has run
	if has, err := HasRuntimeData("inst", "gw", "0"); err != nil || has {
		t.Fatalf("HasRuntimeData without a running compressor = %v, %v", has, err)
	}
	running := true
	snapshot.Timestamp = snapshot.Timestamp.Add(-15 * time.Minute)
	snapshot.CompressorActive = &running
	if err := SaveTemperatureSnapshot(snapshot); err != nil {
		t.Fatal(err)
	}
	if has, err := HasRuntimeData("inst", "gw", "0"); err != nil || !has {
		t.Fatalf("HasRuntimeData with a running compressor = %v, %v", has, err)
	}
	if has, _ := HasRuntimeData("inst", "other-gw", "0"); has {
		t.Error("run time of another gateway must not count")
	}
	power := 1636.0
	snapshot.Timestamp = snapshot.Timestamp.Add(-15 * time.Minute)
	snapshot.CompressorPower = &power
	if err := SaveTemperatureSnapshot(snapshot); err != nil {
		t.Fatal(err)
	}
	if has, err := HasElectricityData("inst", "gw", "0"); err != nil || !has {
		t.Fatalf("HasElectricityData with power = %v, %v", has, err)
	}
	if has, _ := HasElectricityData("inst", "other-gw", "0"); has {
		t.Error("power of another gateway must not count")
	}
}

// TestSnapshotGridRodBurnerDiagnosis records §14a limit, locks, heating rod and burner diagnosis counters (migration 13)
func TestSnapshotGridRodBurnerDiagnosis(t *testing.T) {
	dbMutex.Lock()
	oldDB, oldInit := eventDB, dbInitialized
	eventDB, dbInitialized = nil, false
	dbMutex.Unlock()
	t.Cleanup(func() {
		dbMutex.Lock()
		if eventDB != nil {
			eventDB.Close()
		}
		eventDB, dbInitialized = oldDB, oldInit
		dbMutex.Unlock()
	})
	if err := InitEventDatabase(filepath.Join(t.TempDir(), "test.db")); err != nil {
		t.Fatal(err)
	}

	prop := func(kind string, v any) map[string]any { return map[string]any{"type": kind, "value": v} }
	str := func(v string) map[string]any { return map[string]any{"value": prop("string", v)} }
	active := func(v bool) map[string]any { return map[string]any{"active": prop("boolean", v)} }

	extract := func(list []Feature) *TemperatureSnapshot {
		t.Helper()
		s := extractTemperatureSnapshot(parseFeatures(list, "inst", "gw", "0"), "inst", "gw", "0", &Account{ID: "a", Name: "A"})
		if s == nil {
			t.Fatal("no snapshot extracted")
		}
		return s
	}
	check := func(name string, v *float64, want float64) {
		t.Helper()
		if v == nil || *v != want {
			t.Errorf("%s = %v, want %v", name, v, want)
		}
	}

	// Limited by the grid operator, locked externally, rod running by its status, faults on both burners
	s := extract([]Feature{
		{Feature: "device.power.consumption.limitation", Properties: str("14aEEBUS")},
		{Feature: "device.power.statusReport.consumption", Properties: map[string]any{
			"status": prop("string", "limitedByGridOperator"), "limit": prop("number", 4200.0)}},
		{Feature: "heating.external.lock", Properties: active(true)},
		{Feature: "device.lock.malfunction", Properties: active(false)},
		{Feature: "heating.heatingRod", Properties: active(true)},
		{Feature: "heating.heatingRod.status", Properties: map[string]any{
			"overall": prop("boolean", false), "level1": prop("boolean", true)}},
		{Feature: "heating.heatingRod.statistics", Properties: map[string]any{
			"starts": prop("number", 47.0), "hours": prop("number", 12.0)}},
		{Feature: "heating.secondaryHeatGenerator.valves.threeWay", Properties: map[string]any{
			"current": prop("number", 35.0), "target": prop("number", 40.0)}},
		{Feature: "heating.burners.0.statistics", Properties: map[string]any{
			"starts": prop("number", 1520.0), "hours": prop("number", 318.0)}},
		{Feature: "device.timeseries.burner.stops", Properties: map[string]any{
			"normalStopAllStops": prop("number", 196.0), "timeAllStops": prop("number", 29347.0),
			"flameLossDuringOperationAllStops": prop("number", 2.0), "noIgnitionAtStartAllStops": prop("number", 1.0),
			"flameLossDuringOperationLastStops": prop("number", 1.0)}},
		{Feature: "device.timeseries.dhw.burner.stops", Properties: map[string]any{
			"normalStopAllStops": prop("number", 50.0), "undervoltageAllStops": prop("number", 3.0)}},
		{Feature: "device.timeseries.water.pressure.peaks", Properties: map[string]any{
			"countOne": prop("number", 33.0), "countTwo": prop("number", 2.0), "timestampOne": prop("string", "2026-12-09T08:00:00.000Z")}},
	})
	if err := SaveTemperatureSnapshot(s); err != nil {
		t.Fatal(err)
	}
	got, err := GetTemperatureSnapshots("inst", "gw", "0", time.Now().Add(-time.Hour), time.Now().Add(time.Hour), 0)
	if err != nil || len(got) != 1 {
		t.Fatalf("got %d snapshots, err %v", len(got), err)
	}
	r := got[0]
	check("grid_limited", r.GridLimited, 1)
	check("grid_power_limit", r.GridPowerLimit, 4200)
	check("external_lock", r.ExternalLock, 1)
	check("malfunction_lock", r.MalfunctionLock, 0)
	check("heating_rod_active", r.HeatingRodActive, 1)
	check("heating_rod_starts", r.HeatingRodStarts, 47)
	check("heating_rod_hours", r.HeatingRodHours, 12)
	check("burner_fault_stops", r.BurnerFaultStops, 6)
	check("pressure_peaks", r.PressurePeaks, 35)
	check("secondary_heat_generator_mixer", r.SecondaryHeatGeneratorMixer, 35)
	check("burner_starts", r.BurnerStarts, 1520)
	check("burner_hours", r.BurnerHours, 318)

	// Not limited (values of the Vitocal 250-A), rod only present (#306): no running state, it stays unknown
	s = extract([]Feature{
		{Feature: "device.power.consumption.limitation", Properties: str("14aOff")},
		{Feature: "device.power.statusReport.consumption", Properties: map[string]any{
			"status": prop("string", "unlimitedAutonomous"), "limit": prop("number", 4870.0)}},
		{Feature: "heating.heatingRod", Properties: active(true)},
		{Feature: "heating.heatingRod.power.consumption.current", Properties: value(0.0)},
	})
	check("grid_limited off", s.GridLimited, 0)
	check("grid_power_limit off", s.GridPowerLimit, 4870)
	check("heating_rod_active from power 0", s.HeatingRodActive, 0)
	if s.ExternalLock != nil || s.BurnerFaultStops != nil || s.PressurePeaks != nil || s.HeatingRodStarts != nil ||
		s.SecondaryHeatGeneratorMixer != nil || s.BurnerStarts != nil {
		t.Errorf("values without features must stay nil: lock %v, faults %v, peaks %v, starts %v, mixer %v, burner %v",
			s.ExternalLock, s.BurnerFaultStops, s.PressurePeaks, s.HeatingRodStarts, s.SecondaryHeatGeneratorMixer, s.BurnerStarts)
	}
	s = extract([]Feature{{Feature: "heating.heatingRod", Properties: active(true)}})
	if s.HeatingRodActive != nil {
		t.Errorf("heating.heatingRod {active} alone must not set heating_rod_active, got %v", *s.HeatingRodActive)
	}

	// #307: control connected by EEBUS, not limiting now, placeholder limit -1
	s = extract([]Feature{
		{Feature: "device.power.consumption.limitation", Properties: str("14aEEBUS")},
		{Feature: "device.power.statusReport.consumption", Properties: map[string]any{
			"status": prop("string", "unlimitedControlled"), "limit": prop("number", -1.0)}},
	})
	check("grid_limited EEBUS", s.GridLimited, 0)
	if s.GridPowerLimit != nil {
		t.Errorf("placeholder limit -1 must not be stored, got %v", *s.GridPowerLimit)
	}

	// Migration 14 corrects what 0.2.2/0.2.3 stored: limited with a placeholder limit -> not limited, no limit
	wrong, minusOne, real := 1.0, -1.0, 4200.0
	s.GridLimited, s.GridPowerLimit = &wrong, &minusOne
	s.Timestamp = time.Now().Add(-30 * time.Minute)
	if err := SaveTemperatureSnapshot(s); err != nil {
		t.Fatal(err)
	}
	if err := fixGridLimitedValues(); err != nil {
		t.Fatal(err)
	}
	got, err = GetTemperatureSnapshots("inst", "gw", "0", time.Now().Add(-time.Hour), time.Now().Add(time.Hour), 0)
	if err != nil || len(got) != 2 {
		t.Fatalf("got %d snapshots, err %v", len(got), err)
	}
	for _, row := range got {
		if row.GridPowerLimit != nil && *row.GridPowerLimit == real {
			check("real limitation kept", row.GridLimited, 1)
			continue
		}
		check("placeholder limitation corrected", row.GridLimited, 0)
		if row.GridPowerLimit != nil {
			t.Errorf("placeholder limit must be removed, got %v", *row.GridPowerLimit)
		}
	}
}

// TestSnapshotSpreadCommonSupply: with a buffer the common supply comes first, the secondary circuit while a
// second heat generator heats; other boiler temperatures never count for the spread (#329)
func TestSnapshotSpreadCommonSupply(t *testing.T) {
	str := func(v string) map[string]any {
		return map[string]any{"value": map[string]any{"type": "string", "value": v}}
	}
	deltaT := func(name string, extra []Feature, want float64) {
		t.Helper()
		list := append([]Feature{
			{Feature: "heating.sensors.temperature.return", Properties: value(30.0)},
			{Feature: "heating.secondaryCircuit.sensors.temperature.supply", Properties: value(34.0)},
			{Feature: "heating.sensors.volumetricFlow.allengra", Properties: value(1000.0)},
		}, extra...)
		s := extractTemperatureSnapshot(parseFeatures(list, "inst", "gw", "0"), "inst", "gw", "0", &Account{ID: "a", Name: "A"})
		if s == nil || s.HeatingCircuit0DeltaT == nil {
			t.Fatalf("%s: no spread", name)
		}
		if got := *s.HeatingCircuit0DeltaT; got < want-1e-9 || got > want+1e-9 {
			t.Errorf("%s: spread %v, want %v", name, got, want)
		}
	}
	commonSupply := func(v float64) Feature {
		return Feature{Feature: "heating.boiler.sensors.temperature.commonSupply", Properties: value(v)}
	}
	status := func(v string) Feature {
		return Feature{Feature: "heating.secondaryHeatGenerator.status", Properties: str(v)}
	}

	deltaT("common supply warmer", []Feature{commonSupply(35.0), status("standby")}, 5)
	deltaT("common supply colder", []Feature{commonSupply(33.5)}, 3.5)
	deltaT("heating rod or gas heats", []Feature{commonSupply(36.0), status("heating")}, 4)
	deltaT("boiler temperature colder", []Feature{{Feature: "heating.boiler.temperature", Properties: value(20.0)}}, 4)
	deltaT("boiler temperature warmer", []Feature{{Feature: "heating.boiler.temperature", Properties: value(35.0)}}, 4)
	deltaT("boiler temperature before common supply", []Feature{
		{Feature: "heating.boiler.temperature", Properties: value(50.0)}, commonSupply(33.0)}, 3)
}

// TestBoilerTempSource: the measured boiler temperature counts before heating.boiler.temperature, which stays at
// 0 on a Vitotronic 200 KO2B, and after the common supply, in any order of the features (#342)
func TestBoilerTempSource(t *testing.T) {
	feature := func(name string, v float64) Feature {
		return Feature{Feature: name, Properties: map[string]any{"value": map[string]any{"type": "number", "value": v}}}
	}
	boiler := feature("heating.boiler.temperature", 0)
	main := feature("heating.boiler.sensors.temperature.main", 44)
	common := feature("heating.boiler.sensors.temperature.commonSupply", 40)
	disconnected := Feature{Feature: "heating.boiler.sensors.temperature.main",
		Properties: map[string]any{"status": map[string]any{"type": "string", "value": "notConnected"}}}
	outside := feature("heating.sensors.temperature.outside", 5)
	for _, tt := range []struct {
		name string
		list []Feature
		want float64
	}{
		{"boiler first", []Feature{outside, boiler, main}, 44},
		{"sensor first", []Feature{outside, main, boiler}, 44},
		{"common supply last", []Feature{outside, boiler, main, common}, 40},
		{"common supply first", []Feature{outside, common, main, boiler}, 40},
		{"sensor not connected", []Feature{outside, feature("heating.boiler.temperature", 50), disconnected}, 50},
	} {
		s := extractTemperatureSnapshot(parseFeatures(tt.list, "inst", "gw", "0"), "inst", "gw", "0", &Account{ID: "a", Name: "A"})
		if s == nil || s.BoilerTemp == nil {
			t.Fatalf("%s: no boiler temperature", tt.name)
		}
		if *s.BoilerTemp != tt.want {
			t.Errorf("%s: boiler temperature %v, want %v", tt.name, *s.BoilerTemp, tt.want)
		}
	}
}

// TestSpreadSupply: the supply of the spread by plant type and state, never by which sensor is warmer (#329)
func TestSpreadSupply(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	heating, standby := "heating", "standby"
	cases := []struct {
		name                       string
		buffer                     bool
		circuit, secondary, common *float64
		commonIsSupply             bool
		status                     *string
		want                       *float64
	}{
		{"buffer: common supply, even if colder", true, f(35), f(34), f(33.5), true, &standby, f(33.5)},
		{"buffer: common supply, even if warmer", true, f(35), f(34), f(36), true, nil, f(36)},
		{"buffer: second generator heats", true, f(35), f(34), f(36), true, &heating, f(34)},
		{"buffer: second generator heats, no secondary", true, f(35), nil, f(36), true, &heating, f(36)},
		{"buffer: no common supply", true, f(35), f(34), nil, false, nil, f(34)},
		{"buffer: boiler temperature is no supply", true, f(35), f(34), f(50), false, nil, f(34)},
		{"buffer: only the circuit", true, f(35), nil, nil, false, nil, f(35)},
		{"no buffer: circuit, even if colder", false, f(35), f(34), f(36), true, nil, f(35)},
		{"no buffer: second generator heats", false, f(35), f(34), f(36), true, &heating, f(34)},
		{"no buffer: second generator heats, no secondary", false, f(35), nil, f(36), true, &heating, f(35)},
		{"no buffer, no circuit: common supply", false, nil, f(34), f(33), true, nil, f(33)},
		{"no buffer, no circuit: secondary", false, nil, f(34), f(50), false, nil, f(34)},
		{"nothing", true, nil, nil, nil, false, nil, nil},
	}
	for _, c := range cases {
		s := &TemperatureSnapshot{HeatingCircuit0SupplyTemp: c.circuit, HPSecondaryCircuitSupplyTemp: c.secondary,
			BoilerTemp: c.common, SecondaryHeatGeneratorStatus: c.status}
		got := spreadSupply(s, c.buffer, &powerFallbacks{commonSupply: c.commonIsSupply})
		if (got == nil) != (c.want == nil) || (got != nil && *got != *c.want) {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

// TestHeatingRodStages: the stages of the heating rod from the messages S.131-S.133 and S.217-S.219 (#335)
func TestHeatingRodStages(t *testing.T) {
	dbMutex.Lock()
	oldDB, oldInit := eventDB, dbInitialized
	eventDB, dbInitialized = nil, false
	dbMutex.Unlock()
	t.Cleanup(func() {
		dbMutex.Lock()
		if eventDB != nil {
			eventDB.Close()
		}
		eventDB, dbInitialized = oldDB, oldInit
		dbMutex.Unlock()
	})
	if err := InitEventDatabase(filepath.Join(t.TempDir(), "test.db")); err != nil {
		t.Fatal(err)
	}

	event := func(device, clock, code string, active bool) Event {
		return Event{EventTimestamp: "2026-02-15T" + clock + ".000Z", EventType: "device-status", ErrorCode: code, Active: &active,
			InstallationID: "inst", GatewaySerial: "gw", DeviceID: device}
	}
	if err := SaveEventsToDB([]Event{
		// Newest first, as the API sends them
		event("0", "13:00:00", "S.133", true), // after the period
		event("0", "11:01:55", "S.217", true),
		event("0", "11:01:55", "S.131", false),
		event("0", "10:46:12", "S.218", false),
		event("0", "10:46:12", "S.132", true),
		event("1", "10:30:00", "S.133", true), // another device
		event("0", "09:30:00", "S.131", true), // the state the period begins with
		event("0", "08:10:00", "S.131", false),
		event("0", "08:00:00", "S.131", true),
	}); err != nil {
		t.Fatal(err)
	}

	at := func(clock string) time.Time {
		ts, err := time.Parse(time.RFC3339, "2026-02-15T"+clock+"Z")
		if err != nil {
			t.Fatal(err)
		}
		return ts
	}
	got, err := GetHeatingRodStages("inst", "gw", "0", at("10:00:00"), at("12:00:00"))
	if err != nil {
		t.Fatal(err)
	}
	want := map[string][][2]int64{
		"1": {{at("09:30:00").UnixMilli(), 1}, {at("11:01:55").UnixMilli(), 0}},
		"2": {{at("10:46:12").UnixMilli(), 1}},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("stages = %v, want %v", got, want)
	}
}
