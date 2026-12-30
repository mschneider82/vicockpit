// ViCockpit: power of a heat pump, computed the same way on the heating page and the overview (#314).
// Thermal power from flow and spread, electrical power from the inverter (with the correction factor
// of the device settings) and the momentary coefficient of performance. Loaded after vc-shell.js.
(function () {
    'use strict';

    // Features the computation reads; dashboard-render-engine.js builds its key features from the same lists
    const POWER_FEATURES = {
        supplyTemp: ['heating.circuits.0.sensors.temperature.supply'],                    // Vorlauf zum Heizkreis (IDU)
        secondarySupplyTemp: ['heating.secondaryCircuit.sensors.temperature.supply'],     // Vorlauf von der ODU zur IDU
        returnTemp: ['heating.sensors.temperature.return'],                               // Rücklauf IDU = Zulauf Wärmetauscher ODU
        // Vitotronic boilers report the measured temperature as sensors.temperature.main, boiler.temperature can stay at 0 (#342)
        boilerTemp: ['heating.boiler.sensors.temperature.commonSupply', 'heating.boiler.sensors.temperature.main', 'heating.boiler.temperature.current', 'heating.boiler.temperature'],
        commonSupplyTemp: ['heating.boiler.sensors.temperature.commonSupply'],                // gemeinsamer Vorlauf der Wärmeerzeuger
        secondaryHeatGeneratorStatus: ['heating.secondaryHeatGenerator.status'],           // Heizstab bzw. Gas beim Hybrid
        compressorPower: ['heating.inverters.0.sensors.power.output'],
        compressorPowerConsumptionCurrent: ['heating.compressors.0.power.consumption.current'],
        compressorHeatProductionCurrent: ['heating.compressors.0.heat.production.current'],
        volumetricFlow: ['heating.sensors.volumetricFlow.allengra'],
    };

    // Innermost value of nested { value, unit } objects
    function unwrap(val) {
        while (val && typeof val === 'object' && val.value !== undefined) val = val.value;
        return val;
    }

    // Density of water in kg/m³ at the given temperature (approximation)
    function waterDensity(tempC) {
        return 1000 - 0.3 * tempC;
    }

    // Whether the second heat generator (heating rod, gas boiler of a hybrid) heats right now, from
    // heating.secondaryHeatGenerator.status; like the heating page, every status but off and standby counts
    function secondaryHeatGeneratorHeats(kf) {
        const status = kf.secondaryHeatGeneratorStatus ? unwrap(kf.secondaryHeatGeneratorStatus.value) : null;
        return typeof status === 'string' && status !== '' && status !== 'off' && status !== 'standby';
    }

    // Spread for all parts of the heating page and the overview. The supply is picked by plant type and
    // state, never by which sensor is warmer (#329); spreadSupply in temperature_scheduler.go has the same
    // order and the same names:
    //   circuitSupply    heating.circuits.0.sensors.temperature.supply        kf.supplyTemp           page: Gemeinsamer Vorlauf
    //   secondarySupply  heating.secondaryCircuit.sensors.temperature.supply  kf.secondarySupplyTemp  page: Vorlauf Sekundärkreis
    //   commonSupply     heating.boiler.sensors.temperature.commonSupply      kf.commonSupplyTemp     page: Vorlauf Wärmeerzeuger
    // While a second heat generator (heating rod, gas boiler of a hybrid) heats, its heat is in the common
    // supply and in the heating circuit's supply: then the secondary circuit, which holds only the heat pump's
    // heat, with or without a buffer.
    // Otherwise, without a buffer the return belongs to the heating circuit, so its supply counts.
    // With a buffer the common supply carries the water in every mode, heating and hot water; the secondary
    // circuit's sensor does not follow hot water in every plant (250-A).
    // If a sensor is missing, the next one in the list counts.
    function spread(kf, hasHotWaterBuffer) {
        const number = (f) => {
            const v = f ? unwrap(f.value) : null;
            return typeof v === 'number' ? v : null;
        };
        const returnTemp = number(kf.returnTemp);
        const circuitSupply = { value: number(kf.supplyTemp), label: 'Spreizung Heizkreis' };
        const secondarySupply = { value: number(kf.secondarySupplyTemp), label: 'Spreizung Sekundärkreis' };
        const commonSupply = { value: number(kf.commonSupplyTemp), label: 'Spreizung W.-Erzeuger' };

        let order;
        if (secondarySupply.value !== null && secondaryHeatGeneratorHeats(kf)) {
            order = [secondarySupply];
        } else if (hasHotWaterBuffer == false) {
            order = [circuitSupply, commonSupply, secondarySupply];
        } else {
            order = [commonSupply, secondarySupply, circuitSupply];
        }
        const supply = returnTemp === null ? null : order.find((s) => s.value !== null);

        if (!supply) {
            return { spreizung: null, supplyTemp: null, returnTemp: null, label: 'Spreizung', isValid: false };
        }
        const spreizung = supply.value - returnTemp;
        return {
            spreizung: spreizung,
            supplyTemp: supply.value,
            returnTemp: returnTemp,
            label: supply.label,
            isValid: spreizung > 0
        };
    }

    // Key features for the computation from raw features: a list of { feature, properties } as
    // /api/features delivers it, or a Map feature name -> properties
    function powerKeyFeatures(rawFeatures) {
        const props = rawFeatures instanceof Map ? (name) => rawFeatures.get(name)
            : (name) => {
                const found = (rawFeatures || []).find((f) => f.feature === name && f.isEnabled !== false);
                return found ? found.properties : null;
            };
        const kf = {};
        Object.keys(POWER_FEATURES).forEach((key) => {
            for (const name of POWER_FEATURES[key]) {
                const value = (props(name) || {}).value;
                if (value && value.value !== null && value.value !== undefined) {
                    kf[key] = value;
                    break;
                }
            }
        });
        return kf;
    }

    // Power of a heat pump: { thermalW, electricalW, cop, correctionFactor, shown }; shown only while
    // the electrical power is above zero, as the heating page always did. Flow and spread first
    // (the inverter's electrical power belongs to that), then the direct values of Oplink devices.
    function heatPumpPower(kf, settings) {
        let hasHotWaterBuffer = true;
        if (settings && settings.hasHotWaterBuffer !== null && settings.hasHotWaterBuffer !== undefined) {
            hasHotWaterBuffer = settings.hasHotWaterBuffer;
        }
        const correctionFactor = (settings && settings.powerCorrectionFactor) || 1.0;
        let electricalW = null;
        let thermalW = null;

        const flow = kf.volumetricFlow ? unwrap(kf.volumetricFlow.value) : null;
        if (kf.volumetricFlow) {
            const result = spread(kf, hasHotWaterBuffer);
            if (result.isValid && typeof flow === 'number') {
                // Q = ṁ × c × ΔT with ṁ = ρ × V̇ (l/h → m³/s) and c = 4180 J/(kg·K)
                const massFlow = waterDensity(result.supplyTemp) * (flow / 3600000);
                thermalW = massFlow * 4180 * result.spreizung;
                if (kf.compressorPower && kf.compressorPower.value !== undefined) {
                    electricalW = unwrap(kf.compressorPower.value) * correctionFactor;
                }
            }
        }

        if (thermalW === null && kf.compressorHeatProductionCurrent) {
            const heat = unwrap(kf.compressorHeatProductionCurrent.value);
            if (typeof heat === 'number') thermalW = heat; // already in watt
        }
        if (electricalW === null && kf.compressorPowerConsumptionCurrent) {
            const consumption = unwrap(kf.compressorPowerConsumptionCurrent.value);
            if (typeof consumption === 'number') electricalW = consumption * 1000 * correctionFactor; // kW → W
        }

        const shown = electricalW !== null && electricalW > 0;
        return {
            thermalW,
            electricalW,
            cop: shown && thermalW !== null ? thermalW / electricalW : null,
            correctionFactor,
            shown,
        };
    }

    window.ViCockpit = Object.assign(window.ViCockpit || {}, {
        POWER_FEATURES,
        powerKeyFeatures,
        heatPumpPower,
        spread,
        waterDensity,
    });
})();
