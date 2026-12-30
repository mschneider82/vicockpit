// ViCockpit overview: the state of one house at a glance.
// It reads what the other pages read as well. Features and events are cached by the
// backend for five minutes, so the overview causes no additional load on the Viessmann API.
(function () {
    'use strict';
    const { h, icon, lampbox } = window.ViCockpit;

    // Same time range as the event log uses by default, so both share the backend cache
    const EVENT_DAYS = 1;
    const MAX_ROWS = 6;
    const MAX_MEASUREMENTS = 12;   // Readouts in the card of values recorded by scripts
    const SIDE_MEASUREMENTS = 3;   // More than this go into the wide column under the heating (#315)

    const AREAS = {
        heating: { title: 'Heizung', icon: 'heating', href: '/dashboard' },
        rooms: { title: 'Räume', icon: 'rooms', href: '/smartclimate' },
        ventilation: { title: 'Lüftung', icon: 'ventilation', href: '/vitovent' },
        energy: { title: 'Energie', icon: 'energy', href: '/vitocharge' },
    };

    const DEVICE_TYPES = {
        heating: 'Heizgerät',
        systemController: 'Systemregler',
        indoorUnit: 'Inneneinheit',
        outdoorUnit: 'Außeneinheit',
        ventilation: 'Lüftungsgerät',
        electricityStorage: 'Stromspeicher',
        vehicleChargingStation: 'Wallbox',
        '3rdPartyPV': 'Photovoltaik',
        tcu: 'Kommunikationsmodul',
        hems: 'Energiemanager',
        zigbee: 'Funkgerät',
        roomControl: 'Raumsteuerung',
    };

    const UNITS = {
        celsius: '°C',
        kelvin: 'K',
        percent: '%',
        watt: 'W',
        kilowatt: 'kW',
        kilowattpeak: 'kWp',
        kilowattHour: 'kWh',
        bar: 'bar',
        revolutionsPerSecond: 'U/s',
    };

    const MODES = {
        standby: 'Standby',
        off: 'Aus',
        heating: 'Heizen',
        cooling: 'Kühlen',
        heatingCooling: 'Heizen/Kühlen',
        dhw: 'Warmwasser',
        dhwAndHeating: 'Heizen + Warmwasser',
        dhwAndHeatingCooling: 'Heizen/Kühlen + Warmwasser',
        forcedReduced: 'Reduziert',
        forcedNormal: 'Normal',
        normal: 'Normal',
        reduced: 'Reduziert',
        comfort: 'Komfort',
        normalHeating: 'Normal',
        reducedHeating: 'Reduziert',
        comfortHeating: 'Komfort',
        normalCooling: 'Normal (Kühlen)',
        reducedCooling: 'Reduziert (Kühlen)',
        comfortCooling: 'Komfort (Kühlen)',
        normalEnergySaving: 'Normal (Sparbetrieb)',
        reducedEnergySaving: 'Reduziert (Sparbetrieb)',
        comfortEnergySaving: 'Komfort (Sparbetrieb)',
        holiday: 'Urlaub',
        screedDrying: 'Estrichtrocknung',
        eco: 'Eco',
        // Hot water modes, named as in the choice on the Warmwasser page
        balanced: 'Balanced',
        efficient: 'Eco',
        efficientWithMinComfort: 'Komfort',
        frostprotection: 'Frostschutz',
        summerEco: 'Sommer Eco',
        fixed: 'Festwert',
        permanent: 'Dauerbetrieb',
        ventilation: 'Lüften',
        sensorDriven: 'Sensorgeführt',
        sensorOverride: 'Sensor mit Vorrang',
        levelOne: 'Stufe 1',
        levelTwo: 'Stufe 2',
        levelThree: 'Stufe 3',
        levelFour: 'Stufe 4',
    };

    const $ = (id) => document.getElementById(id);
    let run = 0;

    // ------------------------------------------------------------------
    // Small helpers
    // ------------------------------------------------------------------

    async function fetchJSON(url) {
        const res = await fetch(url);
        if (!res.ok) throw new Error((await res.text()).trim() || 'HTTP ' + res.status);
        return res.json();
    }

    function number(value, digits) {
        return value.toLocaleString('de-DE', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    }

    // entry: { value, unit } as the Viessmann API delivers a property
    function display(entry) {
        if (!entry || entry.value === null || entry.value === undefined) return null;
        if (typeof entry.value !== 'number') return { text: MODES[entry.value] || String(entry.value), unit: '' };
        // Compressor speed in U/min, as on the heating page
        if (entry.unit === 'revolutionsPerSecond') return { text: number(entry.value * 60, 0), unit: 'U/min' };
        const digits = entry.unit === 'celsius' || entry.unit === 'kelvin' || entry.unit === 'bar' || entry.unit === 'kilowatt' || entry.unit === 'kilowattpeak' ? 1 : 0;
        return { text: number(entry.value, digits), unit: UNITS[entry.unit] || '' };
    }

    function plain(entry) {
        const shown = display(entry);
        return shown ? (shown.unit ? shown.text + ' ' + shown.unit : shown.text) : '–';
    }

    function time(timestamp) {
        const date = new Date(timestamp);
        if (isNaN(date)) return '';
        const clock = date.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
        if (date.toDateString() === new Date().toDateString()) return clock;
        return date.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' }) + ' ' + clock;
    }

    // ------------------------------------------------------------------
    // Features of a device
    // ------------------------------------------------------------------

    function featuresUrl(house, device) {
        return '/api/features?installationId=' + encodeURIComponent(house.installationId) +
            '&gatewaySerial=' + encodeURIComponent(device.gatewaySerial) +
            '&deviceId=' + encodeURIComponent(device.deviceId);
    }

    // Loads the features of several devices; a failed device keeps its error instead of failing all
    function loadFeatures(house, devices) {
        return Promise.all(devices.map(async (device) => {
            try {
                const features = await fetchJSON(featuresUrl(house, device));
                const index = new Map();
                (features.rawFeatures || []).forEach((feature) => index.set(feature.feature, feature.properties || {}));
                return { device, index, settings: index.has('heating.compressors.0') ? await deviceSettings(house, device) : null };
            } catch (err) {
                return { device, index: new Map(), error: err.message };
            }
        }));
    }

    // Device settings (power correction, buffer) as the heating page uses them; null without
    async function deviceSettings(house, device) {
        if (!house.accountId) return null;
        try {
            const data = await fetchJSON('/api/device-settings/get?accountId=' + encodeURIComponent(house.accountId) +
                '&installationId=' + encodeURIComponent(house.installationId) + '&deviceId=' + encodeURIComponent(device.deviceId));
            // Same names as in window.deviceSettingsCache of the heating page (dashboard-controls.js)
            return data && data.success ? {
                powerCorrectionFactor: data.compressorPowerCorrectionFactor || 1.0,
                hasHotWaterBuffer: data.hasHotWaterBuffer,
            } : null;
        } catch (err) {
            return null;
        }
    }

    // First property with a value among the given feature names
    function prop(index, names, property) {
        for (const name of [].concat(names)) {
            const entry = (index.get(name) || {})[property || 'value'];
            if (entry && entry.value !== null && entry.value !== undefined) return entry;
        }
        return null;
    }

    // First property with a value, together with the device and the feature it came from
    function locate(entries, names, property) {
        for (const entry of entries) {
            for (const name of [].concat(names)) {
                const found = prop(entry.index, name, property);
                if (found) return { value: found, device: entry.device, feature: name };
            }
        }
        return null;
    }

    function firstProp(entries, names, property) {
        const found = locate(entries, names, property);
        return found ? found.value : null;
    }

    function isActive(index, name) {
        const entry = prop(index, name, 'active');
        return entry ? entry.value === true : null;
    }

    // What a heating device is and does, derived from its features
    function heatSource(entry) {
        const index = entry.index;
        const compressor = index.has('heating.compressors.0');
        const burner = index.has('heating.burners.0');
        const secondary = prop(index, 'heating.secondaryHeatGenerator.status');
        const source = { compressor, burner, secondary, running: null, state: '–' };

        const model = entry.device.modelId || '';
        source.kind = compressor && burner ? 'Hybridgerät'
            : compressor ? 'Wärmepumpe'
            : burner && /vitodens|vitocrossal|vitopend/i.test(model) ? 'Gas-Brennwertgerät'
            : burner && /vitoladens|vitorondens/i.test(model) ? 'Öl-Brennwertgerät'
            : burner ? 'Heizkessel'
            : DEVICE_TYPES[entry.device.deviceType] || 'Heizgerät';

        if (entry.error) {
            source.state = 'nicht erreichbar';
            return source;
        }

        const compressorOn = compressor ? isActive(index, 'heating.compressors.0') : null;
        const burnerOn = burner ? isActive(index, 'heating.burners.0') : null;
        if (compressorOn) {
            const speed = prop(index, 'heating.compressors.0.speed.current');
            source.state = speed ? 'Verdichter ' + plain(speed) : 'Verdichter läuft';
        } else if (burnerOn) {
            const modulation = prop(index, 'heating.burners.0.modulation');
            source.state = modulation ? 'Brenner ' + plain(modulation) : 'Brenner läuft';
        } else if (compressorOn === false || burnerOn === false) {
            source.state = 'Bereit';
        }
        if (compressorOn !== null || burnerOn !== null) source.running = Boolean(compressorOn || burnerOn);
        return source;
    }

    // ------------------------------------------------------------------
    // Building blocks
    // ------------------------------------------------------------------

    function card(area, title, iconName, options) {
        const opts = options || {};
        const head = h('div', { class: 'vc-card__head' }, icon(iconName), h('h2', { class: 'vc-card__title', text: title }));
        const body = h('div', { class: 'ov-card__body' }, skeleton());
        const el = h('section', { class: 'vc-card', 'data-area': area }, head, body);
        if (opts.href) {
            head.append(h('a', { class: 'vc-card__link', href: opts.href }, opts.linkText || 'Öffnen', icon('arrow')));
        }
        let content = [body];
        const api = {
            el,
            // Chips go between title and link
            chip(text, tone) {
                const link = head.querySelector('.vc-card__link');
                const chip = h('span', { class: 'vc-chip', 'data-tone': tone || null, text });
                if (link) head.insertBefore(chip, link); else head.append(chip);
            },
            // A button at the end of the head, after the link
            action(button) {
                head.append(button);
            },
            // Replaces what the card shows; may be called again (Messwerte after "Anpassen")
            fill(...children) {
                const next = children.flat().filter(Boolean);
                const anchor = content.find((node) => node.parentNode);
                if (anchor) anchor.before(...next); else el.append(...next);
                content.forEach((node) => { if (!next.includes(node)) node.remove(); });
                content = next;
            },
            note(text, isError) {
                api.fill(h('p', { class: 'vc-card__note' + (isError ? ' is-error' : ''), text }));
            },
        };
        return api;
    }

    function skeleton() {
        return [
            h('div', { class: 'vc-skeleton vc-skeleton--value' }),
            h('div', { class: 'vc-skeleton vc-skeleton--line', style: 'margin-top: 12px' }),
        ];
    }

    function readout(label, entry, sub, extraClass) {
        const shown = display(entry);
        const value = h('div', { class: 'vc-readout__value' });
        if (!shown) {
            value.classList.add('is-missing');
            value.textContent = '–';
        } else {
            if (typeof entry.value !== 'number') value.classList.add('is-text');
            value.append(shown.text);
            if (shown.unit) value.append(h('span', { class: 'vc-readout__unit', text: shown.unit }));
        }
        return h('div', { class: 'vc-readout' + (extraClass ? ' ' + extraClass : '') },
            h('div', { class: 'vc-label', text: label }),
            value,
            sub ? h('div', { class: 'vc-readout__sub', text: sub }) : null);
    }

    function row(options) {
        const el = h(options.href ? 'a' : 'div', { class: 'vc-row', href: options.href || null });
        if (options.time) el.append(h('span', { class: 'vc-row__time', text: options.time }));
        if (options.lamp !== undefined) el.append(h('span', { class: 'vc-lamp', 'data-state': options.lamp }));
        el.append(h('span', { class: 'vc-row__main' },
            h('span', { class: 'vc-row__title', text: options.title }),
            options.sub ? h('span', { class: 'vc-row__sub', text: options.sub }) : null));
        if (options.value) el.append(options.value);
        if (options.chip) el.append(h('span', { class: 'vc-chip', 'data-tone': options.chip.tone || null, text: options.chip.text }));
        if (options.href) el.append(icon('arrow'));
        return el;
    }

    function rows(items, more) {
        const list = h('div', { class: 'vc-rows' }, items);
        if (more) list.append(h('div', { class: 'vc-row' }, h('span', { class: 'vc-row__sub', text: more })));
        return list;
    }

    // ------------------------------------------------------------------
    // History: a small curve under a value, from the local data recording (ViCockpit.spark)
    // ------------------------------------------------------------------

    const deviceKey = (device) => device.gatewaySerial + '/' + device.deviceId;

    function heatingHref(house, device) {
        return AREAS.heating.href + '?installationId=' + encodeURIComponent(house.installationId) +
            '&deviceId=' + encodeURIComponent(device.deviceId) +
            '&gatewaySerial=' + encodeURIComponent(device.gatewaySerial);
    }

    // History of the values scripts record for a house, optionally with one series ("ext:<name>") chosen: the
    // heating page shows them together with the device values, a house without heating device has /verlauf
    function historyHref(house, name) {
        const heating = (house.areas || []).find((area) => area.kind === 'heating');
        const device = heating && heating.devices.length ? heating.devices[0] : null;
        const series = name ? '&series=' + encodeURIComponent('ext:' + name) : '';
        return device
            ? heatingHref(house, device) + series + '#verlauf'
            : '/verlauf?installationId=' + encodeURIComponent(house.installationId) + series;
    }

    // Feature → column of the data recording, as temperature_scheduler.go stores it
    function historyColumn(feature) {
        const circuit = /^heating\.circuits\.([0-3])\.sensors\.temperature\.supply$/.exec(feature);
        if (circuit) return 'heating_circuit_' + circuit[1] + '_supply_temp';
        return {
            'heating.sensors.temperature.outside': 'outside_temp',
            'heating.sensors.temperature.return': 'return_temp',
            'heating.secondaryCircuit.sensors.temperature.supply': 'hp_secondary_circuit_supply_temp',
            'heating.boiler.sensors.temperature.commonSupply': 'boiler_temp',
            'heating.boiler.sensors.temperature.main': 'boiler_temp',
            'heating.buffer.sensors.temperature.main': 'buffer_temp',
            'heating.bufferCylinder.sensors.temperature.main': 'buffer_temp',
            'heating.dhw.sensors.temperature.hotWaterStorage': 'dhw_temp',
            'heating.dhw.sensors.temperature.dhwCylinder': 'dhw_temp',
        }[feature] || null;
    }

    // Recorded rows of the last hours per device
    function loadHistory(house, devices) {
        return Promise.all(devices.map(async (device) => [deviceKey(device),
            await window.ViCockpit.sparkHistory(house.installationId, device.gatewaySerial, device.deviceId)]))
            .then((pairs) => new Map(pairs));
    }

    // Curve for a value located in the features, if the recording has it
    function curveFor(house, history, found, label) {
        if (!found || !history || typeof found.value.value !== 'number') return null;
        const column = historyColumn(found.feature);
        const rows = column ? history.get(deviceKey(found.device)) : null;
        if (!rows || !rows.length) return null;
        const shown = display(found.value);
        return window.ViCockpit.spark({
            points: window.ViCockpit.sparkPoints(rows, column),
            value: found.value.value,
            unit: shown ? shown.unit : '',
            label,
            // The heating page shows this series in its history (and drops the parameter from the address)
            href: heatingHref(house, found.device) + '&series=' + encodeURIComponent(column) + '#verlauf',
        });
    }

    function setLamp(lamps, key, label, state, value) {
        lamps.set(key, { label, state, value });
        const box = $('ovLamps');
        box.textContent = '';
        lamps.forEach((lamp) => box.append(lampbox(lamp)));
    }

    // ------------------------------------------------------------------
    // Areas
    // ------------------------------------------------------------------

    // A readout with the curve of its value below, where the recording has one
    function measured(house, history, label, found, sub, extraClass) {
        const el = readout(label, found ? found.value : null, sub, extraClass);
        const curve = curveFor(house, history, found, label);
        if (curve) el.append(curve);
        return el;
    }

    // Thermal power, electrical power and COP of a heat pump while it runs, computed like on the
    // heating page (vc-power.js), each with its recorded curve (#314)
    function powerReadouts(house, history, entry) {
        const power = window.ViCockpit.heatPumpPower(window.ViCockpit.powerKeyFeatures(entry.index), entry.settings);
        if (!power.shown) return [];
        const recorded = history ? history.get(deviceKey(entry.device)) : null;
        const item = (label, value, unit, digits, column, scale, sub) => {
            const el = h('div', { class: 'vc-readout' },
                h('div', { class: 'vc-label', text: label }),
                h('div', { class: 'vc-readout__value' }, number(value, digits),
                    unit ? h('span', { class: 'vc-readout__unit', text: unit }) : null),
                sub ? h('div', { class: 'vc-readout__sub', text: sub }) : null);
            if (recorded && recorded.length) {
                // Fewer than two recorded values give no curve (append(null) would write "null")
                const curve = window.ViCockpit.spark({
                    points: window.ViCockpit.sparkPoints(recorded, column).map((point) => ({ t: point.t, v: point.v * scale })),
                    value, unit, label, digits,
                    href: heatingHref(house, entry.device) + '&series=' + encodeURIComponent(column) + '#verlauf',
                });
                if (curve) el.append(curve);
            }
            return el;
        };
        const cf = power.correctionFactor;
        const readouts = [];
        if (power.thermalW !== null) readouts.push(item('Thermische Leistung', power.thermalW / 1000, 'kW', 2, 'thermal_power', 1, 'berechnet'));
        // The recording keeps the uncorrected power in W; its curve gets the same factor and unit
        const corrected = cf != 1.0 ? 'korrigiert' : null;
        readouts.push(power.electricalW < 1000
            ? item('Elektrische Leistung', power.electricalW, 'W', 0, 'compressor_power', cf, corrected)
            : item('Elektrische Leistung', power.electricalW / 1000, 'kW', 2, 'compressor_power', cf / 1000, corrected));
        if (power.cop !== null) readouts.push(item('Arbeitszahl momentan', power.cop, '', 2, 'cop', 1 / cf, 'berechnet'));
        return readouts;
    }

    function renderHeating(house, heatingCard, dhwCard, entries, lamps, history) {
        const sources = entries.map(heatSource);
        const hybrid = sources.some((s) => s.compressor) && sources.some((s) => s.burner || s.secondary);
        if (hybrid) heatingCard.chip('Hybrid', 'accent');
        else if (sources.some((s) => s.compressor)) heatingCard.chip('Wärmepumpe');
        else if (sources.some((s) => s.burner)) heatingCard.chip('Heizkessel');

        // The first enabled heating circuit stands for the house
        const enabled = firstProp(entries, 'heating.circuits', 'enabled');
        const circuit = enabled && Array.isArray(enabled.value) && enabled.value.length ? enabled.value[0] : '0';
        const base = 'heating.circuits.' + circuit;
        const circuitName = firstProp(entries, base + '.name', 'name');
        const program = firstProp(entries, base + '.operating.programs.active');

        const readouts = [
            measured(house, history, 'Außen', locate(entries, 'heating.sensors.temperature.outside')),
            measured(house, history, 'Vorlauf', locate(entries, [
                base + '.sensors.temperature.supply',
                'heating.secondaryCircuit.sensors.temperature.supply',
                'heating.boiler.sensors.temperature.commonSupply',
                'heating.boiler.sensors.temperature.main',
            ]), circuitName ? String(circuitName.value) : null),
            measured(house, history, 'Rücklauf', locate(entries, 'heating.sensors.temperature.return')),
        ];
        const buffer = locate(entries, ['heating.bufferCylinder.sensors.temperature.main', 'heating.buffer.sensors.temperature.main']);
        if (buffer) readouts.push(measured(house, history, 'Puffer', buffer));
        readouts.push(readout('Betriebsart', firstProp(entries, base + '.operating.modes.active'),
            program ? 'Programm ' + plain(program) : null));
        const pump = entries.find((entry) => !entry.error && entry.index.has('heating.compressors.0'));
        if (pump) readouts.push(...powerReadouts(house, history, pump));

        heatingCard.fill(
            h('div', { class: 'vc-readouts' }, readouts),
            rows(entries.map((entry, i) => {
                const source = sources[i];
                const named = entry.device.name && entry.device.name !== entry.device.modelId;
                return row({
                    href: heatingHref(house, entry.device),
                    lamp: entry.error ? 'warn' : source.running ? 'on' : 'off',
                    title: named ? entry.device.name : source.kind,
                    sub: (named ? source.kind + ' · ' : '') + entry.device.modelId,
                    value: h('span', { class: 'vc-row__value', text: source.state }),
                });
            })));

        // Lamps: one per heat source that can run, numbered only if there are several of a kind
        const counts = {};
        const numbered = (label) => {
            counts[label] = (counts[label] || 0) + 1;
            const total = sources.filter((s) => (s.compressor ? 'Verdichter' : s.burner ? 'Brenner' : '') === label).length;
            return total > 1 ? label + ' ' + counts[label] : label;
        };
        const separateBoiler = sources.some((s) => s.burner && !s.compressor);
        sources.forEach((source, i) => {
            if (source.compressor || source.burner) {
                const label = numbered(source.compressor ? 'Verdichter' : 'Brenner');
                setLamp(lamps, 'source' + i, label, source.running ? 'on' : 'off', source.running ? source.state.replace(/^\S+ /, '') : 'Aus');
            }
            // A boiler with its own lamp needs no second one as auxiliary heater of the heat pump
            if (source.secondary && !separateBoiler) {
                const idle = ['off', 'standby'].indexOf(source.secondary.value) !== -1;
                setLamp(lamps, 'secondary' + i, 'Zuheizer', idle ? 'off' : 'on', idle ? 'Aus' : plain(source.secondary));
            }
        });

        renderDhw(house, dhwCard, entries, lamps, history);
    }

    function renderDhw(house, dhwCard, entries, lamps, history) {
        const found = locate(entries, [
            'heating.dhw.sensors.temperature.hotWaterStorage',
            'heating.dhw.sensors.temperature.dhwCylinder',
            'heating.dhw.sensors.temperature.hotWaterStorage.top',
        ]);
        const actual = found ? found.value : null;
        const target = firstProp(entries, 'heating.dhw.temperature.main');
        if (!actual && !target) {
            dhwCard.el.remove();
            return;
        }

        const charging = firstProp(entries, 'heating.dhw.charging', 'active');
        const mode = firstProp(entries, 'heating.dhw.operating.modes.active');
        if (charging && charging.value === true) dhwCard.chip('Bereitung läuft', 'ok');
        else if (mode) dhwCard.chip(plain(mode));
        if (charging) setLamp(lamps, 'dhw', 'Warmwasser', charging.value ? 'on' : 'off', charging.value ? 'Bereitung läuft' : 'Bereit');

        // Scale of the tape: 30 to 70 °C (a colder store stands at the left end), so that the band
        // of a few kelvin stays visible. The band shows where heating starts and stops (hysteresis),
        // the knob the measured value.
        const position = (value) => Math.max(0, Math.min(100, ((value - 30) / 40) * 100)) + '%';
        const band = dhwBand(entries, target);
        const degrees = (value) => number(value, 1) + ' °C';
        const tape = h('div', { class: 'vc-tape', title: band ? 'Erwärmung beginnt bei ' + degrees(band.on) + ' und endet bei ' + degrees(band.off) : null });
        if (band) tape.append(h('span', { class: 'vc-tape__band', style: '--from: ' + position(band.on) + '; --to: ' + position(band.off) }));
        if (target) tape.append(h('span', { class: 'vc-tape__target', style: '--target: ' + position(target.value) }));
        if (actual) tape.append(h('span', { class: 'vc-tape__thumb', style: '--actual: ' + position(actual.value) }));

        dhwCard.fill(
            measured(house, history, 'Speicher', found, null, 'vc-readout--xl'),
            h('div', {},
                tape,
                h('div', { class: 'vc-tape__scale' }, h('span', { text: '30' }), h('span', { text: '50' }), h('span', { text: '70 °C' }))),
            h('div', { class: 'vc-target' },
                h('span', { class: 'vc-label', text: 'Soll' }),
                h('span', { class: 'is-setpoint', text: plain(target) }),
                band ? h('span', { class: 'vc-tape__range', text: 'Ein ' + number(band.on, 1) + ' · Aus ' + degrees(band.off) }) : null));
    }

    // Hot water heating starts switchOnValue below the setpoint and stops switchOffValue above it
    // (older devices only know one value, the start)
    function dhwBand(entries, target) {
        if (!target || typeof target.value !== 'number') return null;
        const feature = 'heating.dhw.temperature.hysteresis';
        const on = firstProp(entries, feature, 'switchOnValue') || firstProp(entries, feature, 'value');
        const off = firstProp(entries, feature, 'switchOffValue');
        if (!on || typeof on.value !== 'number') return null;
        return { on: target.value - on.value, off: target.value + (off && typeof off.value === 'number' ? off.value : 0) };
    }

    // Rooms of another system (setExternalRoom) are recorded as "Raum: <name>": their row leads to the history
    const EXTERNAL_ROOM_PREFIX = 'Raum: ';
    // Switching difference of a thermostat when the room brings none (as on the rooms page)
    const DEFAULT_HYSTERESIS = 0.3;

    function renderRooms(roomsCard, area, data, house) {
        const rooms = (data && data.rooms) || [];
        if (!rooms.length) {
            roomsCard.fill(
                h('p', { class: 'vc-card__note', text: 'Noch keine Räume eingerichtet.' }),
                rows(area.devices.slice(0, MAX_ROWS).map((device) => row({
                    title: device.name,
                    sub: DEVICE_TYPES[device.deviceType] || device.deviceType,
                }))));
            return;
        }
        roomsCard.chip(rooms.length + (rooms.length === 1 ? ' Raum' : ' Räume'));

        const degrees = (value) => ({ value, unit: 'celsius' });
        // Sorted by name like the rooms page (#316); the API delivers them by room number
        const title = (room) => room.roomName || 'Raum ' + room.roomId;
        const sorted = [...rooms].sort((a, b) =>
            title(a).localeCompare(title(b), 'de', { sensitivity: 'base', numeric: true }) || a.roomId - b.roomId);
        roomsCard.fill(rows(sorted.slice(0, MAX_ROWS).map((room) => {
            const details = [];
            if (typeof room.humidity === 'number') details.push(number(room.humidity, 0) + ' % Feuchte');
            if (room.windowOpen) details.push('Fenster offen');
            if (room.condensationRisk) details.push('Kondensationsgefahr');
            if (room.stale) details.push('veraltet, Stand ' + time(room.updatedAt));

            const value = h('span', { class: 'vc-row__value' }, typeof room.temperature === 'number' ? plain(degrees(room.temperature)) : '–');
            if (typeof room.heatingSetpoint === 'number') {
                value.append(' ', h('small', { class: 'is-setpoint', text: 'Soll ' + plain(degrees(room.heatingSetpoint)) }));
                // Deviation as on the rooms page: amber beyond the switching difference of the thermostat (#313, #327)
                if (typeof room.temperature === 'number' && room.temperatureStatus === 'connected') {
                    const deviation = Math.round((room.temperature - room.heatingSetpoint) * 10) / 10;
                    const swing = typeof room.hysteresis === 'number' ? room.hysteresis : DEFAULT_HYSTERESIS;
                    const sign = deviation > 0 ? '+' : deviation < 0 ? '−' : '';
                    value.append(h('small', {
                        class: deviation < -swing - 1e-9 ? 'is-below' : null,
                        title: 'Abweichung vom Soll',
                        text: ' · ' + sign + number(Math.abs(deviation), 1) + ' K',
                    }));
                }
            }
            return row({
                lamp: room.windowOpen || room.condensationRisk || room.stale ? 'warn' : undefined,
                title: title(room),
                sub: details.join(' · '),
                value,
                href: room.external && room.roomName ? historyHref(house, EXTERNAL_ROOM_PREFIX + room.roomName) : null,
            });
        }), rooms.length > MAX_ROWS ? (rooms.length - MAX_ROWS) + ' weitere' : null));
    }

    // Values scripts record with record() for this house, e.g. PV power or a power meter
    // Energy since midnight of a power series (W or kW) in kWh, or null. Same rule as history(…, "kwh") in
    // scripts_record.go: each value holds until the next one, at most 15 minutes, the last one until now.
    const ENERGY_MAX_STEP = 15 * 60 * 1000;
    function energyToday(points, unit) {
        const factor = { w: 1 / 1000, kw: 1 }[String(unit || '').trim().toLowerCase()];
        if (!factor) return null;
        const midnight = new Date().setHours(0, 0, 0, 0);
        const now = Date.now();
        const today = points.filter((p) => p[0] >= midnight && p[0] <= now);
        if (!today.length) return null;
        let kwh = 0;
        today.forEach((p, i) => {
            const end = i + 1 < today.length ? today[i + 1][0] : now;
            const step = Math.min(end - p[0], ENERGY_MAX_STEP);
            if (step > 0) kwh += p[1] * factor * step / 3600000;
        });
        return kwh;
    }

    // ------------------------------------------------------------------
    // Messwerte: which values the card shows and in which order, per house in this browser (#327). Only the
    // dialog changes that, and only with "Speichern": nothing on the card moves when it is touched.
    // ------------------------------------------------------------------

    const MEASURE_KEY = 'vicockpit_overview_measurements';

    function measureChoices() {
        try {
            const all = JSON.parse(window.ViCockpit.store.get(MEASURE_KEY) || '{}');
            return all && typeof all === 'object' ? all : {};
        } catch (e) {
            return {};
        }
    }

    function measureChoice(house) {
        const choice = measureChoices()[house.installationId];
        return choice && Array.isArray(choice.order) && Array.isArray(choice.hidden) ? choice : null;
    }

    // All series in the chosen order, each with shown or not. Values recorded since the choice come last.
    function arrangeMeasurements(series, choice) {
        if (!choice) return series.map((s) => ({ series: s, shown: true }));
        const rank = new Map(choice.order.map((name, i) => [name, i]));
        const hidden = new Set(choice.hidden);
        return series
            .map((s, i) => ({ series: s, shown: !hidden.has(s.name), key: rank.has(s.name) ? rank.get(s.name) : choice.order.length + i }))
            .sort((a, b) => a.key - b.key)
            .map((item) => ({ series: item.series, shown: item.shown }));
    }

    function measureValue(s) {
        const last = s.points[s.points.length - 1];
        return number(last[1], Math.abs(last[1]) >= 100 ? 0 : 1) + (s.unit ? ' ' + s.unit : '');
    }

    // Dialog "Messwerte anpassen": a tick shows a value, the arrows move it. Nothing counts before "Speichern".
    function editMeasurements(house, series, onSave) {
        const items = arrangeMeasurements(series, measureChoice(house)).map((item) => ({ series: item.series, shown: item.shown }));
        let changed = false;
        const list = h('ol', { class: 'ov-arrange' });
        const close = h('button', { type: 'button', class: 'vc-btn vc-btn--ghost vc-btn--icon vc-dialog__close', title: 'Schließen', 'aria-label': 'Schließen' }, icon('close'));
        const reset = h('button', { type: 'button', class: 'vc-btn vc-btn--ghost', text: 'Wie aufgezeichnet', title: 'Alle zeigen, in der Reihenfolge der Aufzeichnung' });
        const cancel = h('button', { type: 'button', class: 'vc-btn is-push', text: 'Abbrechen' });
        const save = h('button', { type: 'button', class: 'vc-btn vc-btn--primary', text: 'Speichern' });
        const panel = h('div', { class: 'vc-dialog__panel', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ovArrangeTitle', tabindex: '-1' },
            h('div', { class: 'vc-dialog__head' },
                h('div', {},
                    h('h2', { class: 'vc-dialog__title', id: 'ovArrangeTitle', text: 'Messwerte anpassen' }),
                    h('p', { class: 'vc-dialog__sub', text: 'Was die Übersicht zeigt und in welcher Reihenfolge. Gilt für dieses Haus in diesem Browser.' })),
                close),
            h('div', { class: 'vc-dialog__body' }, list),
            h('div', { class: 'vc-dialog__foot' }, reset, cancel, save));
        const dialog = h('div', { class: 'vc-dialog' }, panel);

        function move(index, step) {
            const [item] = items.splice(index, 1);
            items.splice(index + step, 0, item);
            changed = true;
            draw();
            // Keep the focus on the arrow that was used, or the other one at either end
            const buttons = list.children[index + step].querySelectorAll('button');
            const target = step < 0 ? buttons[0] : buttons[1];
            (target.disabled ? buttons[step < 0 ? 1 : 0] : target).focus();
        }

        function draw() {
            let rank = 0;
            list.replaceChildren(...items.map((item, i) => {
                if (item.shown) rank++;
                const name = item.series.name;
                const tick = h('input', { type: 'checkbox', checked: item.shown });
                tick.onchange = () => { item.shown = tick.checked; changed = true; draw(); list.children[i].querySelector('input').focus(); };
                const up = h('button', { type: 'button', class: 'vc-btn vc-btn--ghost vc-btn--sm vc-btn--icon ov-arrange__up', title: 'Nach oben', 'aria-label': name + ' nach oben', disabled: i === 0 }, icon('chevron'));
                const down = h('button', { type: 'button', class: 'vc-btn vc-btn--ghost vc-btn--sm vc-btn--icon', title: 'Nach unten', 'aria-label': name + ' nach unten', disabled: i === items.length - 1 }, icon('chevron'));
                up.onclick = () => move(i, -1);
                down.onclick = () => move(i, 1);
                const over = item.shown && rank > MAX_MEASUREMENTS;
                return h('li', { class: 'ov-arrange__item' + (item.shown ? '' : ' is-off') },
                    h('label', { class: 'vc-check ov-arrange__check' }, tick,
                        h('span', { class: 'ov-arrange__name' },
                            h('span', { text: name }),
                            h('small', { text: over ? 'nicht in der Übersicht, sie zeigt höchstens ' + MAX_MEASUREMENTS : measureValue(item.series) }))),
                    up, down);
            }));
        }

        const previous = document.activeElement;
        function finish() {
            document.removeEventListener('keydown', onKey, true);
            dialog.remove();
            if (previous && previous.focus) previous.focus();
        }
        const onKey = (e) => {
            if (e.key !== 'Escape') return;
            e.stopPropagation();
            finish();
        };
        close.onclick = finish;
        cancel.onclick = finish;
        // A click beside the dialog closes it only while nothing was changed
        dialog.addEventListener('click', (e) => { if (e.target === dialog && !changed) finish(); });
        reset.onclick = () => {
            items.splice(0, items.length, ...series.map((s) => ({ series: s, shown: true })));
            changed = true;
            draw();
        };
        save.onclick = () => {
            // Values not recorded in the last 24 hours keep their place and their tick
            const before = measureChoice(house) || { order: [], hidden: [] };
            const present = new Set(series.map((s) => s.name));
            const all = measureChoices();
            all[house.installationId] = {
                order: items.map((item) => item.series.name).concat(before.order.filter((name) => !present.has(name))),
                hidden: items.filter((item) => !item.shown).map((item) => item.series.name).concat(before.hidden.filter((name) => !present.has(name))),
            };
            window.ViCockpit.store.set(MEASURE_KEY, JSON.stringify(all));
            finish();
            onSave();
        };

        draw();
        document.addEventListener('keydown', onKey, true);
        document.body.append(dialog);
        panel.focus();
    }

    function renderMeasurements(measureCard, series, house, hiddenCount) {
        if (!series.length) {
            measureCard.note('Alle Messwerte sind ausgeblendet. Der Knopf oben rechts zeigt sie wieder.');
            return;
        }
        const more = [
            series.length > MAX_MEASUREMENTS ? (series.length - MAX_MEASUREMENTS) + ' weitere' : null,
            hiddenCount ? hiddenCount + ' ausgeblendet' : null,
        ].filter(Boolean).join(' · ');
        measureCard.fill(h('div', { class: 'vc-readouts' }, series.slice(0, MAX_MEASUREMENTS).map((s) => {
            const last = s.points[s.points.length - 1];
            const digits = Math.abs(last[1]) >= 100 ? 0 : 1;
            const energy = energyToday(s.points, s.unit);
            const el = h('div', { class: 'vc-readout' },
                h('div', { class: 'vc-label', text: s.name }),
                h('div', { class: 'vc-readout__value' }, number(last[1], digits),
                    s.unit ? h('span', { class: 'vc-readout__unit', text: s.unit }) : null),
                energy !== null ? h('div', { class: 'vc-readout__sub', text: 'heute ' + number(energy, Math.abs(energy) >= 100 ? 0 : 1) + ' kWh' }) : null,
                h('div', { class: 'vc-readout__sub', text: 'Stand ' + time(last[0]) }));
            const curve = window.ViCockpit.spark({
                points: s.points.map((p) => ({ t: p[0], v: p[1] })), value: last[1], unit: s.unit, label: s.name, digits,
                href: historyHref(house, s.name),
            });
            if (curve) el.append(curve);
            return el;
        })), more ? rows([], more) : null);
    }

    function renderVentilation(ventilationCard, entries) {
        const entry = entries[0];
        if (entry.error) {
            ventilationCard.note('Die Werte konnten nicht geladen werden: ' + entry.error, true);
            return;
        }
        const level = prop(entry.index, 'ventilation.operating.programs.active');
        if (level) ventilationCard.chip(plain(level), 'accent');
        ventilationCard.fill(h('div', { class: 'vc-readouts' },
            readout('Betriebsart', prop(entry.index, 'ventilation.operating.modes.active')),
            readout('Zuluft', prop(entry.index, 'ventilation.sensors.temperature.supply')),
            readout('Abluft', prop(entry.index, 'ventilation.sensors.temperature.extract'))));
    }

    function renderEnergy(energyCard, entries) {
        const storage = entries.filter((entry) => entry.device.deviceType === 'electricityStorage');
        // Photovoltaics of another make behind the energy meter: only its power (#275)
        const pv = entries.filter((entry) => entry.device.deviceType === '3rdPartyPV');
        const others = entries.filter((entry) => entry.device.deviceType !== 'electricityStorage' && entry.device.deviceType !== '3rdPartyPV');
        const parts = [];
        if (storage.length) {
            const charge = firstProp(storage, 'ess.stateOfCharge');
            parts.push(h('div', { class: 'vc-readouts' },
                readout('Photovoltaik', firstProp(storage, 'photovoltaic.production.current')),
                readout('Batterie', charge, 'Leistung ' + plain(firstProp(storage, 'ess.power'))),
                readout('Netz', firstProp(storage, 'pcc.transfer.power.exchange'))));
        } else if (pv.length) {
            parts.push(h('div', { class: 'vc-readouts' },
                readout('Photovoltaik', firstProp(pv, 'photovoltaic.production.current')),
                readout('Installiert', firstProp(pv, 'photovoltaic.installedPeakPower'))));
        }
        if (others.length) {
            parts.push(rows(others.map((entry) => row({
                title: entry.device.name,
                sub: DEVICE_TYPES[entry.device.deviceType] || entry.device.deviceType,
            }))));
        }
        energyCard.fill(parts);
    }

    function renderEvents(eventsCard, house, events, lamps) {
        const deviceNames = new Map();
        house.areas.forEach((area) => area.devices.forEach((device) => {
            deviceNames.set(device.gatewaySerial + '/' + device.deviceId, device.name);
        }));

        const stamp = (event) => new Date(event.eventTimestamp || event.createdAt).getTime() || 0;
        const own = events
            .filter((event) => String(event.installationId) === String(house.installationId))
            .sort((a, b) => stamp(b) - stamp(a));
        const messages = own.filter((event) => event.errorCode);

        // A fault is active as long as its newest message says so
        const newest = new Map();
        messages.forEach((event) => {
            const key = event.gatewaySerial + '/' + event.deviceId + '/' + event.errorCode;
            if (!newest.has(key)) newest.set(key, event);
        });
        const faults = Array.from(newest.values()).filter((event) => event.codeCategory === 'fault' && event.active === true);
        setLamp(lamps, 'system', 'Anlage', faults.length ? 'alarm' : 'on',
            faults.length === 0 ? 'Keine Störung' : faults.length === 1 ? 'Störung ' + faults[0].errorCode : faults.length + ' Störungen');

        if (!messages.length) {
            const others = own.length ? ' ' + own.length + ' weitere Ereignisse wie Werteänderungen stehen im Ereignisprotokoll.' : '';
            eventsCard.note('Keine Meldungen der Geräte in den letzten 24 Stunden.' + others);
            return;
        }

        eventsCard.fill(rows(messages.slice(0, MAX_ROWS).map((event) => {
            const fault = event.codeCategory === 'fault';
            const device = deviceNames.get(event.gatewaySerial + '/' + event.deviceId) || event.modelId || '';
            return row({
                time: time(event.eventTimestamp || event.createdAt),
                lamp: event.active !== true ? 'off' : fault ? 'alarm' : 'on',
                title: event.humanReadable || event.errorDescription || event.errorCode,
                sub: event.errorCode + (device ? ' · ' + device : '') + (event.active === false ? ' · beendet' : ''),
                chip: fault ? { text: 'Störung', tone: event.active ? 'error' : null } : null,
            });
        }), messages.length > MAX_ROWS ? (messages.length - MAX_ROWS) + ' weitere Meldungen in den letzten 24 Stunden' : null));
    }

    function renderDevices(devicesCard, house) {
        const items = house.gateways.map((gateway) => row({
            title: 'Gateway ' + gateway.serial,
            sub: gateway.version ? 'Firmware ' + gateway.version : 'Kommunikationsmodul',
        }));
        house.other.forEach((device) => {
            // The gateway lists itself as a device as well
            if (device.deviceType === 'tcu' || device.deviceId === 'gateway') return;
            items.push(row({
                title: device.name,
                sub: DEVICE_TYPES[device.deviceType] || device.deviceType,
            }));
        });
        devicesCard.fill(rows(items));
    }

    // ------------------------------------------------------------------
    // Page
    // ------------------------------------------------------------------

    function renderEmpty(grid, structure) {
        const failed = structure && structure.error;
        grid.append(h('section', { class: 'vc-card ov-empty' },
            h('h2', { class: 'vc-card__title', text: failed ? 'Die Anlagen konnten nicht geladen werden' : 'Noch keine Anlage verbunden' }),
            h('p', { class: 'vc-card__note', text: failed
                ? 'Meldung: ' + structure.error
                : 'Verbinde ein ViCare-Konto, dann erscheinen hier Heizung, Räume, Lüftung und Energie.' }),
            h('a', { class: 'vc-btn vc-btn--primary', href: '/accounts', text: 'Konto einrichten' })));
    }

    async function load(reloadStructure) {
        const current = ++run;
        autoRefreshTimer.touch();
        const refresh = $('ovRefresh');
        refresh.disabled = true;
        refresh.classList.add('is-busy');

        const structure = await (reloadStructure ? window.ViCockpit.refresh() : window.ViCockpit.ready);
        if (current !== run) return;

        const house = window.ViCockpit.house();
        const grid = $('ovGrid');
        const lamps = new Map();
        grid.textContent = '';
        $('ovLamps').textContent = '';
        $('ovTitle').textContent = house ? (house.name || 'Übersicht') : 'Übersicht';
        $('ovLocation').textContent = house ? house.location : '';

        const tasks = [];
        // A task fills its card; an error stays inside that card
        const task = (target, job) => tasks.push(job().catch((err) => {
            console.error(err);
            if (current === run) target.note('Die Werte konnten nicht geladen werden: ' + err.message, true);
        }));
        // Two columns: the large cards on the left, the small ones on the right
        const main = h('div', { class: 'ov-col' });
        const side = h('div', { class: 'ov-col' });
        let position = 0;
        const add = (item, column) => {
            item.el.style.setProperty('--i', position++);
            column.append(item.el);
            return item;
        };

        if (!house) {
            renderEmpty(grid, structure);
        } else {
            grid.append(main, side);
            const areaOf = (kind) => house.areas.find((area) => area.kind === kind);
            const link = (kind) => AREAS[kind].href + '?installationId=' + encodeURIComponent(house.installationId);
            const areaCard = (kind, column) => add(card(kind, AREAS[kind].title, AREAS[kind].icon, { href: link(kind) }), column);

            const heating = areaOf('heating');
            let heatingEl = null;
            if (heating) {
                const heatingCard = areaCard('heating', main);
                heatingEl = heatingCard.el;
                const dhwCard = add(card('dhw', 'Warmwasser', 'water', { href: link('heating') + '#warmwasser' }), side);
                task(heatingCard, async () => {
                    // The history comes from the local database and is there long before the features
                    const [entries, history] = await Promise.all([
                        loadFeatures(house, heating.devices),
                        loadHistory(house, heating.devices),
                    ]);
                    if (current === run) renderHeating(house, heatingCard, dhwCard, entries, lamps, history);
                });
            }

            const rooms = areaOf('rooms');
            if (rooms) {
                const roomsCard = areaCard('rooms', side);
                task(roomsCard, async () => {
                    const data = await fetchJSON('/api/rooms?installationId=' + encodeURIComponent(house.installationId));
                    if (current === run) renderRooms(roomsCard, rooms, data, house);
                });
            }

            const ventilation = areaOf('ventilation');
            if (ventilation) {
                const ventilationCard = areaCard('ventilation', side);
                task(ventilationCard, async () => {
                    const entries = await loadFeatures(house, ventilation.devices.slice(0, 1));
                    if (current === run) renderVentilation(ventilationCard, entries);
                });
            }

            const energy = areaOf('energy');
            if (energy) {
                const energyCard = areaCard('energy', side);
                task(energyCard, async () => {
                    const entries = await loadFeatures(house, energy.devices);
                    if (current === run) renderEnergy(energyCard, entries);
                });
            }

            // Recorded by scripts; the card only appears when there are values of the last 24 hours. In a house
            // with Viessmann devices it waits for them: up to SIDE_MEASUREMENTS stay in the side column, more get
            // the wide column under the heating, so the heating stays on top and nothing jumps while loading.
            const measureCard = card('measurements', 'Messwerte', 'chart', { href: historyHref(house), linkText: 'Verlauf' });
            const sideSpot = document.createComment('Messwerte');
            measureCard.el.dataset.place = house.local ? 'top' : 'side';
            if (house.local) add(measureCard, main);
            else {
                measureCard.el.style.setProperty('--i', position++);
                side.append(sideSpot);
            }
            task(measureCard, async () => {
                const data = await fetchJSON('/api/external-values/data?installationId=' + encodeURIComponent(house.installationId) + '&hours=24');
                if (current !== run) return;
                // Room temperatures ("Raum: …", from setExternalRoom) are on the rooms card already
                const series = ((data && data.series) || []).filter((s) => s.points.length && !s.name.startsWith(EXTERNAL_ROOM_PREFIX));
                if (!series.length) {
                    if (house.local) measureCard.note('Noch keine Messwerte. Ein Skript zeichnet sie mit record(name, wert, einheit) auf.');
                    return;
                }
                // Again after "Speichern" in the dialog: the card may change its place
                const show = () => {
                    const arranged = arrangeMeasurements(series, measureChoice(house));
                    const shown = arranged.filter((item) => item.shown).map((item) => item.series);
                    if (!house.local) {
                        if (shown.length <= SIDE_MEASUREMENTS) {
                            measureCard.el.dataset.place = 'side';
                            sideSpot.after(measureCard.el);
                        } else {
                            measureCard.el.dataset.place = 'wide';
                            if (heatingEl) heatingEl.after(measureCard.el);
                            else main.prepend(measureCard.el);
                        }
                    }
                    renderMeasurements(measureCard, shown, house, series.length - shown.length);
                };
                const edit = h('button', { type: 'button', class: 'vc-btn vc-btn--ghost vc-btn--sm vc-btn--icon', title: 'Messwerte anpassen', 'aria-label': 'Messwerte anpassen' }, icon('settings'));
                edit.onclick = () => editMeasurements(house, series, show);
                measureCard.action(edit);
                show();
            });

            // A house without Viessmann devices has neither Viessmann messages nor gateways
            if (!house.local) {
                const eventsCard = add(card('events', 'Meldungen', 'events', { href: '/events', linkText: 'Alle Ereignisse' }), main);
                task(eventsCard, async () => {
                    const events = await fetchJSON('/api/events?days=' + EVENT_DAYS);
                    if (current === run) renderEvents(eventsCard, house, events || [], lamps);
                });

                renderDevices(add(card('devices', 'Kommunikation', 'gateway'), side), house);
            }
        }

        await Promise.all(tasks);
        if (current !== run) return;
        const now = new Date();
        $('ovStamp').textContent = 'Stand ' + now.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
        $('ovStamp').title = 'Letzte Aktualisierung: ' + now.toLocaleTimeString('de-DE');
        refresh.disabled = false;
        refresh.classList.remove('is-busy');
    }

    $('ovRefresh').addEventListener('click', () => load(true));

    window.ViCockpit.onHouseChange((house) => {
        history.replaceState(null, '', location.pathname + '?installationId=' + encodeURIComponent(house.installationId));
        load(false);
    });

    // Interval from the settings (default 10 minutes); waits while the tab is in the background
    const autoRefreshTimer = window.ViCockpit.autoRefresh(() => load(true));

    load(false);
})();
