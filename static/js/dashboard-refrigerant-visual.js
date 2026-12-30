// Plant diagrams: heat pump (outdoor air or brine, optionally with a gas condensing boiler as
// hybrid) and gas condensing boiler, each with the current values. Drawn as SVG; all colours come
// from the theme tokens (vc-heating.css, .hz-plant), so they suit both themes. Shown by
// renderPlantDiagram (dashboard-render-heating.js); the type comes from the device settings or is
// detected (plantSchemaFor).

// Diagram types; the keys are stored in the device settings (plantSchema, handlers_devices.go)
const PLANT_SCHEMAS = {
    'air': 'Luft/Wasser-Wärmepumpe',
    'brine': 'Sole/Wasser-Wärmepumpe',
    'hybrid-air': 'Hybrid: Luft-Wärmepumpe und Gas',
    'hybrid-brine': 'Hybrid: Sole-Wärmepumpe und Gas',
    'gas': 'Gas-Brennwertgerät',
};

// What kind of heat generator the device is: 'heatpump', 'boiler' or null
function plantDeviceKind(kf) {
    if (!kf) return null;
    if (kf.compressorActive != null || kf.compressorSpeed != null || kf.compressorInletTemp != null || kf.compressorHours != null) {
        return 'heatpump';
    }
    const burnerActive = typeof rawFeatureProperty === 'function' ? rawFeatureProperty('heating.burners.0', 'active') : null;
    if (kf.burnerModulation != null || burnerActive !== null) return 'boiler';
    return null;
}

// Model of a heat pump as the device reports it (heating.device.variant, e.g. "Vitocal250AH"), or null
function plantVariant() {
    if (typeof rawFeatureProperty !== 'function') return null;
    const variant = rawFeatureProperty('heating.device.variant', 'value') ?? rawFeatureProperty('device.variant', 'value');
    return typeof variant === 'string' ? variant : null;
}

// Monoblock (Vitocal xxx-A): the whole refrigerant circuit sits in the outdoor unit. Split units (-S)
// have the condenser in the house, brine and water units (-G, -W) stand inside altogether.
function plantMonoblock() {
    return /^Vitocal\s*\d{3}[-_\s]?A/i.test(plantVariant() || '');
}

// Diagram type from the data. The model name says it where known: Vitocal xxx-A (monoblock) and -S
// (split) take outdoor air, -G brine and -W ground water. Otherwise a heat pump with fans is fed by
// outdoor air, one without fans but with a brine return sensor by brine; hybrid if a gas boiler
// belongs to it (isGasHybrid). The former ViEventLog setting "alternatives Bild" (useOtherRefrigerantPic)
// still means brine, but only if the model name does not say otherwise: split units had it set (#322).
function detectPlantSchema(kf, settings = {}) {
    const kind = plantDeviceKind(kf);
    if (kind === 'boiler') return 'gas';
    if (kind !== 'heatpump') return null;
    const hybrid = typeof isGasHybrid === 'function' && isGasHybrid(kf);
    const model = /^Vitocal\s*\d{3}[-_\s]?([ASGW])/i.exec(plantVariant() || '');
    const brine = model
        ? /[GW]/i.test(model[1])
        : settings.useOtherRefrigerantPic === true || (!kf.fan0 && !kf.fan1 && kf.primaryReturnTemp != null);
    return (hybrid ? 'hybrid-' : '') + (brine ? 'brine' : 'air');
}

// The diagram for a device: the type set in the device settings if it fits the device, otherwise the detected one
function plantSchemaFor(kf, settings = {}) {
    const kind = plantDeviceKind(kf);
    const chosen = settings.plantSchema;
    const fits = Boolean(chosen && PLANT_SCHEMAS[chosen] && kind && (kind === 'boiler') === (chosen === 'gas'));
    return { schema: fits ? chosen : detectPlantSchema(kf, settings), auto: !fits };
}

// Values of the gas boiler of a hybrid system from the features of that device (loaded by dashboard-core.js)
function summarizePlantPartner(features, device) {
    const rawFeatures = features && features.rawFeatures;
    if (!rawFeatures) return null;
    const prop = (name, property) => {
        const feature = rawFeatures.find(f => f.feature === name);
        if (!feature || feature.isEnabled === false || !feature.properties || !feature.properties[property]) return null;
        const value = feature.properties[property].value;
        return value === undefined ? null : value;
    };
    const burnerActive = prop('heating.burners.0', 'active');
    const modulation = prop('heating.burners.0.modulation', 'value');
    if (burnerActive === null && modulation === null) return null;
    return {
        burner: true,
        burnerActive: burnerActive === true,
        modulation: typeof modulation === 'number' ? modulation : null,
        supply: prop('heating.boiler.sensors.temperature.commonSupply', 'value')
            ?? prop('heating.boiler.sensors.temperature.main', 'value') ?? prop('heating.boiler.temperature.current', 'value'),
        starts: prop('heating.burners.0.statistics', 'starts'),
        hours: prop('heating.burners.0.statistics', 'hours'),
        bufferSize: prop('heating.configuration.bufferCylinderSize', 'value'),
        href: '/dashboard?installationId=' + encodeURIComponent(device.installationId) +
            '&gatewaySerial=' + encodeURIComponent(device.gatewaySerial || '') +
            '&deviceId=' + encodeURIComponent(device.deviceId) + '#erzeuger',
    };
}

// Drawing parts shared by all diagrams
function plantKit() {
    const fmt = (value, digits = 1) => typeof formatNum === 'function'
        ? formatNum(value, digits)
        : value.toFixed(digits).replace('.', ',');
    const unit = (text) => text ? `<tspan class="hz-plant__unit"> ${text}</tspan>` : '';
    const amount = (value, unitText, digits = 1) => value === null || value === undefined ? null : fmt(value, digits) + unit(unitText);
    const join = (...parts) => {
        const shown = parts.filter(part => part !== null);
        return shown.length ? shown.join('<tspan class="hz-plant__unit"> · </tspan>') : null;
    };
    const chartField = (series) => series && typeof CHART_FIELDS !== 'undefined' && CHART_FIELDS[series] ? series : '';
    const num = (feature) => feature && typeof feature.value === 'number' ? feature.value : null;

    // A value with its label. align: start | middle | end. With a recorded series it opens the history.
    const spot = (x, y, label, value, opts = {}) => {
        if (value === null || value === undefined) return '';
        const series = chartField(opts.series);
        const title = (opts.title || label) + (series ? '. Verlauf öffnen' : '');
        return `
            <g class="hz-plant__value${series ? ' is-link' : ''}" text-anchor="${opts.align || 'start'}"${series ? ` data-series="${series}" tabindex="0" role="link" aria-label="${title}"` : ''}>
                <title>${title}</title>
                <text class="hz-plant__label" x="${x}" y="${y}">${label}</text>
                <text class="hz-plant__num" x="${x}" y="${y + 18}">${value}</text>
            </g>`;
    };

    // Pipes: neutral when nothing flows; otherwise coloured by temperature, with moving dots along the flow
    const pipe = (d, state, moving, reverse = false, thin = false) => `
        <path class="hz-plant__pipe${thin ? ' hz-plant__pipe--thin' : ''}${state ? ' is-' + state : ''}" d="${d}"/>
        ${state && moving ? `<path class="hz-plant__flow${reverse ? ' is-reverse' : ''}" d="${d}"/>` : ''}`;
    const caption = (x, text, y = 388, align = 'middle') => `<text class="hz-plant__caption" x="${x}" y="${y}" text-anchor="${align}">${text}</text>`;

    // Plate heat exchanger (condenser, economizer, brine evaporator): plates in a herringbone pattern
    const plates = (x, y, w, h) => {
        let d = '';
        for (let py = y + 10; py <= y + h - 10; py += 9) d += `M${x + 6},${py} L${x + w / 2},${py + 5} L${x + w - 6},${py} `;
        return `
            <rect class="hz-plant__part" x="${x}" y="${y}" width="${w}" height="${h}" rx="5"/>
            <path class="hz-plant__plates" d="${d}"/>`;
    };

    // Expansion valve as a bow tie, horizontal or vertical
    const valveSymbol = (x, y, vertical = false) => vertical
        ? `<path class="hz-plant__part" d="M${x - 8},${y - 12} L${x + 8},${y - 12} L${x - 8},${y + 12} L${x + 8},${y + 12} Z"/>`
        : `<path class="hz-plant__part" d="M${x - 12},${y - 8} L${x - 12},${y + 8} L${x + 12},${y - 8} L${x + 12},${y + 8} Z"/>`;

    // Circulation pump: a circle with a triangle pointing in the direction of flow (left)
    const pumpSymbol = (x, y, on, title) => `
        <g class="hz-plant__pump${on ? ' is-running' : ''}">
            <title>${title}</title>
            <circle class="hz-plant__part" cx="${x}" cy="${y}" r="14"/>
            <path class="hz-plant__glyph" d="M${x + 8},${y - 9} L${x + 8},${y + 9} L${x - 10},${y} Z"/>
        </g>`;

    // Flame of a burner, about 26 high, centred on x/y
    const flame = (x, y, scale = 1) => `
        <path class="hz-plant__flame" transform="translate(${x},${y}) scale(${scale})"
            d="M0,-13 C3,-6 9,-2 8,5 C7,11 2,13 0,13 C-2,13 -7,11 -8,5 C-9,-2 -3,-6 0,-13 Z M0,1 C2,4 3,7 0,10 C-3,7 -2,4 0,1 Z"/>`;

    // Store or heating circuit as a tank with its temperature
    const spotTankTemp = (x, temp, series, label) => {
        const field = chartField(series);
        const title = label + ' ' + fmt(temp) + ' °C' + (field ? '. Verlauf öffnen' : '');
        return `<g class="hz-plant__value${field ? ' is-link' : ''}" text-anchor="middle"${field ? ` data-series="${field}" tabindex="0" role="link" aria-label="${title}"` : ''}>
                <title>${title}</title>
                <text class="hz-plant__num hz-plant__num--tank" x="${x}" y="224">${fmt(temp)}${unit('°C')}</text>
            </g>`;
    };
    // size: volume in litres, shown small at the bottom when there is no note
    const tank = (x, label, temp, series, state, extraTitle, size = null) => `
        <g class="hz-plant__tank${state === 'on' ? ' is-on' : ''}">
            <rect class="hz-plant__tankbody" x="${x - 38}" y="160" width="76" height="130" rx="14"/>
            <text class="hz-plant__label" x="${x}" y="188" text-anchor="middle">${label}</text>
            ${temp !== null && temp !== undefined ? spotTankTemp(x, temp, series, label) : ''}
            ${extraTitle ? `<text class="hz-plant__note${state === 'on' ? ' is-on' : ''}" x="${x}" y="266" text-anchor="middle">${extraTitle}</text>`
                : size ? `<text class="hz-plant__note" x="${x}" y="266" text-anchor="middle">${fmt(size, 0)} l</text>` : ''}
        </g>`;


    // small tank for IDU, size: volume in litres, shown small at the bottom when there is no note
    const tankIdu = (x, label, temp, series, state, extraTitle, size = null) => `
        <g class="hz-plant__tank${state === 'on' ? ' is-on' : ''}">
            <rect class="hz-plant__tankbody" x="${x - 32}" y="190" width="64" height="65" rx="14"/>
            <text class="hz-plant__label" x="${x}" y="215" text-anchor="middle">${label}</text>
            ${temp !== null && temp !== undefined ? spotTankTemp(x, temp, series, label) : ''}
            ${extraTitle ? `<text class="hz-plant__note${state === 'on' ? ' is-on' : ''}" x="${x}" y="235" text-anchor="middle">${extraTitle}</text>`
                : size ? `<text class="hz-plant__note" x="${x}" y="266" text-anchor="middle">${fmt(size, 0)} l</text>` : ''}
        </g>`;
        

    // A field of its own for the heat source, headed by its name
    const zone = (name, x = 8, w = 178) => `
        <rect class="hz-plant__zone" x="${x}" y="32" width="${w}" height="366" rx="12"/>
        <text class="hz-plant__caption" x="${x + 18}" y="58">${name}</text>`;
    const headline = (value, series, title, x = 26) => {
        if (value === null || value === undefined) return '';
        const field = chartField(series);
        const text = title + (field ? '. Verlauf öffnen' : '');
        return `
            <g class="hz-plant__value${field ? ' is-link' : ''}"${field ? ` data-series="${field}" tabindex="0" role="link" aria-label="${text}"` : ''}>
                <title>${text}</title>
                <text class="hz-plant__num hz-plant__num--big" x="${x}" y="88">${fmt(value)}${unit('°C')}</text>
            </g>`;
    };

    const key = (state, text) => `<span class="hz-plant__key"><span class="hz-plant__swatch${state ? ' is-' + state : ''}"></span>${text}</span>`;
    const frame = (svgWidth, label, content, legendKeys, classes = '') => `
        <div class="hz-plant${classes}" style="--hz-plant-width: ${svgWidth}">
            <div class="hz-plant__scroll">
                <svg viewBox="0 24 ${svgWidth} 392" role="img" aria-label="${label}">
                    ${content}
                </svg>
            </div>
            <div class="hz-plant__legend">${legendKeys.join('')}</div>
        </div>`;

    return { fmt, unit, amount, join, chartField, num, spot, pipe, caption, plates, valveSymbol, pumpSymbol, flame, tank, tankIdu, zone, headline, key, frame };
}

// Device settings of the device on the page
function plantDeviceSettings() {
    const deviceInfo = window.currentDeviceInfo;
    const deviceKey = deviceInfo ? deviceInfo.installationId + '_' + deviceInfo.deviceId : null;
    return (deviceKey && window.deviceSettingsCache && window.deviceSettingsCache[deviceKey]) || {};
}

// Heat pump: heat source, refrigerant circuit and water side. schema: air | brine | hybrid-air | hybrid-brine
function renderRefrigerantCircuitVisual(kf, schema) {
    // A heat pump only
    if (kf.compressorActive == null && kf.compressorSpeed == null && kf.compressorInletTemp == null) return '';

    const { fmt, unit, amount, join, num, spot, pipe, caption, plates, valveSymbol, pumpSymbol, flame, tank, tankIdu, zone, headline, key, frame } = plantKit();
    const raw = (feature, property) => typeof rawFeatureProperty === 'function' ? rawFeatureProperty(feature, property) : null;

    // Device settings: buffer present, speed range, power correction
    const settings = plantDeviceSettings();
    const correctionFactor = settings.powerCorrectionFactor || 1.0;
    const factorText = String(+correctionFactor.toFixed(4)).replace('.', ',');
    if (!schema) schema = plantSchemaFor(kf, settings).schema || 'air';

    const v = {
        outside: num(kf.outsideTemp),
        primarySupply: num(kf.primarySupplyTemp),
        primaryReturn: num(kf.primaryReturnTemp),
        primaryPump: num(kf.primaryRotation),
        fan1: num(kf.fan0),
        fan2: num(kf.fan1),
        evaporation: num(kf.evaporatorTemp),
        overheat: num(kf.evaporatorOverheat),
        economizer: num(kf.economizerTemp),
        valve1: num(kf.expansionValve_0),
        valve2: num(kf.expansionValve_1),
        liquid: num(kf.condensorTemp),
        liquidLine: num(kf.liquidGasTemp),
        suction: num(kf.compressorInletTemp),
        suctionLine: num(kf.suctionGasTemp),
        suctionPressure: num(kf.compressorPressure),
        suctionLinePressure: num(kf.suctionGasPressure),
        hotGas: num(kf.compressorOutletTemp),
        hotGasLine: num(kf.hotGasTemp),
        hotGasPressure: num(kf.hotGasPressure),
        oil: num(kf.compressorOilTemp),
        power: num(kf.compressorPower),
        secondarySupply: num(kf.secondarySupplyTemp),
        circuitSupply: num(kf.supplyTemp),
        // Common supply behind the heating rod (heating.boiler.sensors.temperature.commonSupply)
        commonSupply: typeof raw('heating.boiler.sensors.temperature.commonSupply', 'value') === 'number'
            ? raw('heating.boiler.sensors.temperature.commonSupply', 'value') : null,
        returnTemp: num(kf.returnTemp),
        flow: num(kf.volumetricFlow),
        pressure: num(kf.pressure),
        pump: num(kf.pumpInternal),
        buffer: num(kf.bufferTemp) ?? num(kf.bufferTempTop),
        dhw: num(kf.dhwTemp),
        dhwTarget: num(kf.dhwTarget),
    };

    const brine = schema.endsWith('brine');
    const hybrid = schema.startsWith('hybrid');

    // --- State ---
    const running = typeof isCompressorRunning === 'function'
        ? isCompressorRunning(kf)
        : kf.compressorActive?.value === true || (num(kf.compressorSpeed) || 0) > 0;
    const valve = kf.fourWayValve ? kf.fourWayValve.value : null;
    const defrostFeature = raw('heating.outdoor.defrosting', 'active');
    // heating.outdoor.defrosting turns together with the 4-way valve of the refrigerant circuit, not yet while the
    // defrosting is prepared (#333). Without it there is only the 4/3-way valve, which turns to the integrated
    // buffer minutes earlier: until the supply is colder than the return, the heat pump still heats that water.
    const waterCooled = v.secondarySupply === null || v.returnTemp === null || v.secondarySupply < v.returnTemp;
    const defrost = running && (defrostFeature !== null
        ? defrostFeature === true
        : waterCooled && (valve === 'climatCircuitTwoDefrost' || valve === 'defrost'));
    const dhwCharging = typeof isDhwCharging === 'function' && isDhwCharging(kf);
    const brineFlowing = (v.primaryPump || 0) > 0 || running;

    // Second heat generator: heating.secondaryHeatGenerator is what ViCare calls the (external) Zusatzheizung,
    // in a hybrid the gas boiler, whatever its connectionType says. The heating rod is heating.heatingRod.
    const heaterKnown = Boolean(kf.secondaryHeater || kf.secondaryHeaterState || kf.secondaryHeatGeneratorStatus);
    const heater = typeof secondaryHeaterState === 'function' && kf.secondaryHeater ? secondaryHeaterState(kf) : null;
    const heaterOn = heaterKnown && (heater
        ? heater.isActive
        : ['on', 'heating', true].includes(kf.secondaryHeaterState?.value) || kf.secondaryHeatGeneratorStatus?.value === 'on');
    // Rod present: heating.heatingRod reported; heating only by its status, never by {active} (#306)
    const rod = typeof heatingRodInfo === 'function' ? heatingRodInfo() : { known: false, running: null };
    const rodKnown = rod.known;
    const rodOn = rod.running === true;
    const rodApproval = typeof heatingRodApproval === 'function' ? heatingRodApproval(rod) : null;
    const rodTitle = 'Heizstab ' + (rod.running === null ? '(ob er gerade heizt, meldet die Anlage nicht)' : (rodOn ? 'an' : 'aus')) +
        (rodApproval ? ', freigegeben: ' + rodApproval : '');

    // Gas boiler of a hybrid: its own values from the boiler device if loaded, otherwise what the heat pump reports
    const partner = window.plantPartner && window.plantPartner.burner ? window.plantPartner : null;
    const ownModulation = num(kf.burnerModulation);
    const gasModulation = partner && partner.modulation !== null ? partner.modulation : ownModulation;
    const gasActive = hybrid && ((partner && partner.burnerActive) || (gasModulation || 0) > 0 || heaterOn);
    const heaterTemp = num(kf.secondaryHeaterTemp);
    const gasSupply = partner && typeof partner.supply === 'number' ? partner.supply : (heaterTemp > 0 ? heaterTemp : null);
    const gasValve = raw('heating.secondaryHeatGenerator.valves.threeWay', 'current');

    const waterFlowing = (v.flow || 0) > 0 || (v.pump || 0) > 0 || running || gasActive;

    const dhwExists = v.dhw !== null || Boolean(kf.dhwStatus);
    const dhwOff = kf.dhwStatus && kf.dhwStatus.value === 'off';
    const hysteresis = num(kf.dhwHysteresisSwitchOn) ?? num(kf.dhwHysteresis);
    const dhwCold = v.dhw !== null && v.dhwTarget !== null && hysteresis !== null && v.dhw <= v.dhwTarget - hysteresis;

    // Compressor speed in U/min, plus the share of the speed range if the device settings know it
    let speed = null;
    let speedShare = null;
    if (kf.compressorSpeed && typeof kf.compressorSpeed.value === 'number') {
        speed = kf.compressorSpeed.value * (kf.compressorSpeed.unit === 'revolutionsPerSecond' ? 60 : 1);
        if (settings.max > settings.min && speed > 0) {
            speedShare = Math.max(0, Math.min(100, Math.round(((speed - settings.min) / (settings.max - settings.min)) * 100)));
        }
    }

    // Thermal power and COP from the power tile (vc-power.js), so both show the same values; the
    // electrical power of the compressor also while the tile has none (no valid spread)
    const tile = window.ViCockpit?.heatPumpPower ? window.ViCockpit.heatPumpPower(kf, settings) : {};
    const thermalKW = typeof tile.thermalW === 'number' ? tile.thermalW / 1000 : null;
    const electricW = typeof tile.electricalW === 'number' ? tile.electricalW : (v.power !== null ? v.power * correctionFactor : null);
    const cop = typeof tile.cop === 'number' ? tile.cop : null;

    // Finned coil (air evaporator): thin fins, the refrigerant tube winding through them from the
    // inlet at the top (y 100) to the outlet at the bottom (y 340), both on the right-hand side
    const finnedCoil = (x, y, w, h, state, moving, reverse) => {
        let fins = '';
        for (let fx = x + 5; fx <= x + w - 5; fx += 5) fins += `M${fx},${y + 5} V${y + h - 5} `;
        // Short straight passes joined by round bends that reach almost to the frame
        const passes = 11;
        const step = 240 / passes;
        const r = (step / 2).toFixed(2);
        const left = x + 14;
        const right = x + w - 14;
        let tube = `M${x + w},100`;
        for (let k = 0; k <= passes; k++) {
            const yk = 100 + k * step;
            const end = k % 2 === 0 ? left : right;
            tube += ` H${end}`;
            if (k < passes) tube += ` A${r},${r} 0 0 ${k % 2 === 0 ? 0 : 1} ${end},${(yk + step).toFixed(1)}`;
        }
        tube += ` H${x + w}`;
        return `
            <rect class="hz-plant__part" x="${x}" y="${y}" width="${w}" height="${h}" rx="5"/>
            <path class="hz-plant__fins" d="${fins}"/>
            ${pipe(tube, state, moving, reverse, true)}`;
    };

    const fanSymbol = (x, y, speedValue, title) => {
        const blade = 'M0,0 C3,-9 12,-14 17,-9 C20,-5 13,1 0,0 Z';
        return `
            <g class="hz-plant__fan${speedValue > 0 ? ' is-running' : ''}">
                <title>${title}</title>
                <circle class="hz-plant__part" cx="${x}" cy="${y}" r="24"/>
                <g transform="translate(${x},${y})">
                    <g class="hz-plant__blades">
                        <path d="${blade}"/><path d="${blade}" transform="rotate(120)"/><path d="${blade}" transform="rotate(240)"/>
                        <circle r="3.5"/>
                    </g>
                </g>
            </g>`;
    };

    // --- Refrigerant circuit ---
    // In operation: hot gas from the compressor over the four-way valve to the condenser, warm liquid to
    // the expansion valve, cold after it through the evaporator, cool suction gas over the valve back.
    // When defrosting the valve crosses over: the evaporator gets the hot gas, the circuit runs the
    // other way round; the compressor itself always takes in suction gas and gives off hot gas.
    const ref = (normal, reversed) => running ? (defrost ? reversed : normal) : '';
    // heating.evaporators.0.sensors.temperature.liquid is the evaporation temperature on the 250-A, but other
    // units (Vitocal 222-S, #323) report the liquid line before the expansion there. Then it is the same value
    // as liquidGas, which the diagram shows already, or warmer than the suction gas while heating: evaporated
    // refrigerant only gets warmer on its way to the compressor.
    const suctionTemp = v.suction ?? v.suctionLine;
    const evaporationIsLiquidLine = v.evaporation !== null && v.liquidLine !== null && Math.abs(v.evaporation - v.liquidLine) < 0.05;
    const evaporationTooWarm = running && !defrost && v.evaporation !== null && suctionTemp !== null && v.evaporation > suctionTemp;
    // Vitocal 250-A family (also 250-AH): as in its service menu, no injection but an inner heat exchanger.
    // The liquid goes from the condenser over valve 1 through the exchanger and over valve 2, which expands
    // it, to the evaporator; the suction gas from the four-way valve takes up heat in the exchanger on its
    // way to the compressor. The economizer temperature of the API is the liquid at the exchanger.
    // The suction gas of the API is measured at the compressor inlet, so after the exchanger: its value
    // stands at the short pipe from the exchanger down to the compressor.
    // Only by the model name: the 250-SH (R32 split) may report the same product family but has another circuit (#322)
    const innerExchanger = /^Vitocal25\dA/i.test(plantVariant() || '');
    // Economizer with injection: if its sensor reports a value, or valve 2 is reported and the economizer
    // sensor is not marked as missing (the 250-SH reports valve 2 but "notConnected" for it, #322)
    const economizerMissing = raw('heating.economizers.0.sensors.temperature.liquid', 'status') === 'notConnected';
    const hasEconomizer = !innerExchanger && (v.economizer !== null || (v.valve2 !== null && !economizerMissing));
    const liquidLine = innerExchanger ? `
        ${pipe('M288,100 H240', ref('cold', 'warm'), running, defrost)}
        ${pipe('M430,100 H312', ref('warm', 'cold'), running, defrost)}
        ${pipe('M628,100 H490', ref('warm', 'cold'), running, defrost)}
        ${pipe('M740,100 H652', ref('warm', 'cold'), running, defrost)}
        ${pipe('M452,328 V312 H410 V150 H430', running ? 'cool' : '', running)}
        ${pipe('M460,182 V222', running ? 'cool' : '', running)}
        ${plates(430, 82, 60, 100)}
        ${valveSymbol(300, 100)}
        ${valveSymbol(640, 100)}
        ${spot(460, 50, 'Innerer WT', amount(v.economizer, '°C'), { align: 'middle', title: 'Innerer Wärmeübertrager: die Flüssigkeit vom Verflüssiger wärmt das Sauggas vor dem Verdichter. Temperatur der Flüssigkeit' })}
        ${spot(300, 66, 'Ventil 2', amount(v.valve2, '%', 0), { align: 'middle', title: 'Öffnung Expansionsventil 2: entspannt die Flüssigkeit vor dem Verdampfer' })}
        ${spot(640, 66, 'Ventil 1', amount(v.valve1, '%', 0), { align: 'middle', title: 'Öffnung Expansionsventil 1, zwischen Verflüssiger und innerem Wärmeübertrager' })}
    ` : `
        ${pipe('M368,100 H240', ref('cold', 'warm'), running, defrost)}
        ${pipe('M740,100 H392', ref('warm', 'cold'), running, defrost)}
        ${pipe('M452,328 V276', running ? 'cool' : '', running)}
        ${valveSymbol(380, 100)}
        ${spot(380, 66, 'Expansion', amount(v.valve1, '%', 0), { align: 'middle', title: 'Öffnung Expansionsventil' })}`;
    const refrigerant = `
        ${liquidLine}
        ${pipe('M240,340 H446', ref('cool', 'hot'), running, defrost)}
        ${pipe('M474,340 H740', ref('hot', 'cool'), running, defrost)}
        ${pipe('M468,276 V328', running ? 'hot' : '', running)}
        ${hasEconomizer ? `
            ${pipe('M650,100 V138', running && !defrost ? 'warm' : '', running && !defrost)}
            ${pipe('M650,162 V200 H460 V222', running && !defrost ? 'cool' : '', running && !defrost)}
            ${plates(500, 82, 70, 130)}
            ${valveSymbol(650, 150, true)}
            ${spot(535, 50, 'Economizer', amount(v.economizer, '°C'), { align: 'middle', title: 'Economizer, Flüssigkeitstemperatur' })}
            ${spot(666, 142, 'Einspritzung', amount(v.valve2, '%', 0), { title: 'Öffnung Expansionsventil 2 (Einspritzung)' })}
        ` : ''}
        ${brine ? plates(200, 80, 40, 280) : finnedCoil(200, 80, 40, 280, ref('cold', 'hot'), running, defrost)}
        ${caption(200, 'Verdampfer', 388, 'start')}
        <g><title>${running && defrost
            ? 'Verflüssiger (Plattenwärmeübertrager), beim Abtauen umgekehrt: das Kältemittel nimmt hier Wärme aus dem Heizwasser auf'
            : 'Verflüssiger (Plattenwärmeübertrager): das Kältemittel gibt hier seine Wärme ans Heizwasser ab und wird dabei flüssig'}</title>
            ${plates(740, 80, 40, 280)}
        </g>
        ${caption(780, 'Verflüssiger', 388, 'end')}
        <g class="hz-plant__compressor${running ? ' is-running' : ''}">
            <title>Verdichter ${running ? 'läuft' : 'steht'}</title>
            <circle class="hz-plant__part" cx="460" cy="250" r="28"/>
            <path class="hz-plant__mark" d="M436,236 L487,243 M436,264 L487,257"/>
        </g>
        <g class="hz-plant__switch${defrost ? ' is-on' : ''}">
            <title>4-Wege-Ventil: ${defrost ? 'Abtauen, Heißgas zum Verdampfer' : 'Heizen, Heißgas zum Verflüssiger'}</title>
            <circle class="hz-plant__part" cx="460" cy="340" r="14"/>
            <path class="hz-plant__mark" d="${defrost ? 'M452,329 L472,341 M468,329 L448,341' : 'M452,329 Q452,340 447,340 M468,329 Q468,340 473,340'}"/>
        </g>
        ${caption(460, '4-Wege-Ventil')}
        ${defrost ? '<text class="hz-plant__note is-on" x="460" y="406" text-anchor="middle">Abtauen</text>' : ''}

        <text class="hz-plant__caption" x="500" y="236">Verdichter</text>
        ${speed !== null ? spot(500, 236, '', join(amount(speed, 'U/min', 0), speedShare !== null ? amount(speedShare, '%', 0) : null), {
            series: 'compressor_speed',
            title: 'Drehzahl Verdichter' + (speedShare !== null ? ' und Anteil am Drehzahlbereich' : '') }) : ''}
        ${v.oil !== null ? `<text class="hz-plant__label" x="500" y="274"><title>Öltemperatur Verdichter</title>Öl ${fmt(v.oil)} °C</text>` : ''}
        ${spot(innerExchanger ? 500 : 440, innerExchanger ? 182 : 296, 'Sauggas', join(amount(v.suction ?? v.suctionLine, '°C'), amount(v.suctionPressure ?? v.suctionLinePressure, 'bar', 2)), {
            align: innerExchanger ? 'start' : 'end', series: v.suction !== null ? 'compressor_inlet_temp' : '', title: 'Sauggas am Verdichtereintritt: Temperatur und Druck' })}
        ${spot(480, 296, 'Heißgas', join(amount(v.hotGas ?? v.hotGasLine, '°C'), amount(v.hotGasPressure, 'bar', 2)), {
            series: v.hotGas !== null ? 'compressor_outlet_temp' : '', title: 'Heißgas am Verdichteraustritt: Temperatur und Druck' })}
        ${v.suction !== null && (v.suctionLine !== null || (v.suctionPressure !== null && v.suctionLinePressure !== null))
            ? spot(330, 372, 'Sauggasleitung', join(amount(v.suctionLine, '°C'), v.suctionPressure !== null ? amount(v.suctionLinePressure, 'bar', 2) : null), { align: 'middle', title: 'Sauggasleitung: Temperatur und Druck' }) : ''}
        ${v.hotGas !== null ? spot(600, 372, 'Heißgasleitung', amount(v.hotGasLine, '°C'), { align: 'middle', title: 'Heißgastemperatur in der Leitung' }) : ''}
        ${kf.evaporatorBaseHeater?.value === true ? `<text class="hz-plant__note is-on" x="200" y="406">Wannenheizung an</text>` : ''}

        ${spot(730, 66, 'Flüssig', amount(v.liquid ?? v.liquidLine, '°C'), { align: 'end', title: 'Flüssigkeitstemperatur nach dem Verflüssiger' })}
        ${v.liquid !== null ? spot(730, 122, 'Flüssiggas', amount(v.liquidLine, '°C'), { align: 'end', title: 'Flüssiggastemperatur' }) : ''}
        ${evaporationIsLiquidLine ? '' : evaporationTooWarm
            ? spot(254, 140, 'Am Verdampfer', amount(v.evaporation, '°C'), { title: 'Temperatur am Verdampfer, Flüssigkeitsseite. Sie liegt über der Sauggastemperatur, ist also nicht die Verdampfungstemperatur' })
            : spot(254, 140, 'Verdampfung', amount(v.evaporation, '°C'), { title: 'Verdampfungstemperatur (Flüssigkeit im Verdampfer)' })}
        ${spot(254, 232, 'Überhitzung', amount(v.overheat, 'K'), { title: 'Überhitzung am Verdampferaustritt' })}
        ${spot(726, 226, 'Thermische Leistung', amount(thermalKW, 'kW', 2), { align: 'end', series: 'thermal_power', title: 'Thermische Leistung, berechnet' })}
        ${spot(726, thermalKW === null ? 236 : 264, 'Elektrische Leistung', electricW === null ? null : (electricW < 1000 ? amount(electricW, 'W', 0) : amount(electricW / 1000, 'kW', 2)), {
            align: 'end', series: 'compressor_power', title: 'Elektrische Leistung Verdichter' + (correctionFactor !== 1 ? `, korrigiert mit Faktor ${factorText}` : '') })}
        ${spot(726, 302, 'Arbeitszahl momentan', cop === null ? null : amount(cop, '', 2), {
            align: 'end', series: 'cop', title: 'Momentane Arbeitszahl: thermische geteilt durch elektrische Leistung' + (correctionFactor !== 1 ? `, elektrische Leistung korrigiert mit Faktor ${factorText}` : '') })}`;

    // Monoblock: a field behind fans, evaporator and the whole refrigerant circuit up to the condenser
    // marks the outdoor unit; the water side right of it is in the house
    const outdoorUnit = !brine && plantMonoblock() ? `
        <rect class="hz-plant__zone hz-plant__zone--unit" x="4" y="28" width="784" height="384" rx="14"/>
        <text class="hz-plant__caption" x="772" y="48" text-anchor="end"><title>Außeneinheit (Monoblock): der ganze Kältekreis von den Lüftern bis zum Verflüssiger</title>Außeneinheit</text>
        <text class="hz-plant__caption" x="806" y="48">Im Haus</text>` : '';

    // --- Heat source: outdoor air with fans, or brine ---
    // An air unit without single fans may report the primary circuit instead, likely its fan (#323)
    const primaryFan = v.fan1 === null && v.fan2 === null ? v.primaryPump : null;
    // Two fans as on the unit (and in ViEventLog): fan 2 on top, fan 1 below; a single fan in the middle
    const twoFans = v.fan1 !== null && v.fan2 !== null;
    const fan1Y = twoFans ? 292 : 231;
    const fan2Y = twoFans ? 170 : 231;
    const arrow = (y) => `M104,${y} H184 M176,${y - 6} L184,${y} L176,${y + 6}`;

    // Brine: a ground probe (U tube below the ground line), cold brine going down, warmer brine coming up
    let groundTicks = '';
    for (let gx = 30; gx <= 120; gx += 10) groundTicks += `M${gx},304 l-8,10 `;
    const source = brine ? `
        ${zone('Sole')}
        ${pipe('M200,340 H84 V376 A14,14 0 0 1 56,376', brineFlowing ? 'cold' : '', brineFlowing)}
        ${pipe('M56,376 V100 H200', brineFlowing ? 'cool' : '', brineFlowing)}
        <g><title>Erdreich oder Grundwasser</title>
            <path class="hz-plant__ground" d="M18,304 H124 ${groundTicks}"/>
        </g>
        ${pumpSymbol(150, 340, (v.primaryPump || 0) > 0, 'Solepumpe')}
        ${spot(128, 66, 'Sole ein', amount(v.primarySupply, '°C'), { align: 'middle', series: 'hp_primary_circuit_supply_temp', title: 'Eintrittstemperatur Primärkreis (Sole)' })}
        ${spot(150, 296, 'Sole aus', amount(v.primaryReturn, '°C'), { align: 'middle', series: 'primary_return_temp', title: 'Austrittstemperatur Primärkreis (Sole)' })}
        ${spot(150, 368, 'Pumpe', amount(v.primaryPump, '%', 0), { align: 'middle', series: 'primary_circuit_rotation', title: 'Drehzahl Primärkreispumpe' })}
        ${spot(84, 196, 'Außen', amount(v.outside, '°C'), { series: 'outside_temp', title: 'Außentemperatur' })}
    ` : `
        ${zone('Außenluft')}
        ${headline(v.outside, 'outside_temp', 'Außentemperatur')}
        ${v.fan1 !== null ? fanSymbol(64, fan1Y, v.fan1, 'Lüfter 1') : ''}
        ${v.fan2 !== null ? fanSymbol(64, fan2Y, v.fan2, 'Lüfter 2') : ''}
        ${spot(64, fan1Y + 44, 'Lüfter 1', amount(v.fan1, '%', 0), { align: 'middle', series: 'fan_0_speed', title: 'Drehzahl Lüfter 1' })}
        ${spot(64, fan2Y + 44, 'Lüfter 2', amount(v.fan2, '%', 0), { align: 'middle', series: 'fan_1_speed', title: 'Drehzahl Lüfter 2' })}
        ${primaryFan !== null ? fanSymbol(64, 231, primaryFan, 'Primärkreis, vermutlich der Lüfter') : ''}
        ${spot(64, 275, 'Primärkreis', amount(primaryFan, '%', 0), { align: 'middle', series: 'primary_circuit_rotation',
            title: 'Drehzahl Primärkreis (heating.primaryCircuit.sensors.rotation), bei einer Luft-Wärmepumpe vermutlich der Lüfter' })}
        <path class="hz-plant__air${(v.fan1 || 0) > 0 || (v.fan2 || 0) > 0 || (primaryFan || 0) > 0 ? ' is-running' : ''}" d="${arrow(170)} ${arrow(292)}"/>
        ${spot(144, 223, 'Lufteintritt', amount(v.primarySupply, '°C'), { align: 'middle', series: 'hp_primary_circuit_supply_temp', title: 'Temperatur der Luft am Verdampfer' })}`;

    // --- Water side: supply (over the gas boiler of a hybrid or the heater) to buffer and hot water store,
    // return over the pump. A hybrid needs room for the boiler: everything right of it moves by wx.
    const wx = hybrid ? 190 : 0;
    // 4/3-way valve (W17 in Viessmann scheme 4742690) at the branch to heating circuit and hot water. Drawn
    // only where the device reports it: others may switch with a 3-way valve or charge with a pump of its own.
    // Its third way leads to the buffer in the indoor unit, which also gives the heat for defrosting (#333):
    // that buffer gets a column of its own below the valve.
    const valveShown = dhwExists && valve !== null;
    const ix = valveShown ? 88 : 0;
    const valveX = 906 + wx;
    const bufferX = 906 + wx + ix;
    const dhwX = 994 + wx + ix;
    const pumpOn = (v.pump || 0) > 0 || (v.flow || 0) > 0;
    // Water from the condenser; with the compressor off it is only as warm as the return
    const hpOut = !waterFlowing ? '' : (running ? (defrost ? 'warm' : 'hot') : (hybrid ? 'warm' : 'hot'));
    // Gas boiler in series after the condenser: the water of the heat pump branches off to it, its supply
    // comes back to the 3-way mixing valve W26 (Viessmann scheme 4742690), which mixes it with the water
    // that goes past. The API reports the share of the boiler in percent; without it the boiler takes
    // all water while it heats and none otherwise.
    const mixShare = typeof gasValve === 'number' ? Math.max(0, Math.min(100, gasValve)) : null;
    const gasThrough = hybrid && waterFlowing && (mixShare !== null ? mixShare > 0 : gasActive);
    const gasBypass = hybrid && waterFlowing && (mixShare !== null ? mixShare < 100 : !gasActive);
    const gasOut = gasActive ? 'hot' : hpOut;
    const supply = gasThrough && gasActive ? 'hot' : hpOut;
    // While defrosting the outdoor unit takes heat from the water: the return is the warmer leg then
    const back = waterFlowing ? (defrost ? 'hot' : 'warm') : '';
    // Way to the integrated buffer: external buffer and hot water are cut off. "climatCircuitOneAndTwo" opens
    // the ways to both buffers. "climateCircuitTwoDefrostDomesticHotWater" is hot water only: Viessmann knows
    // no mixed operation there, and some valves report it all the while, set to 100 % but read at 65 % (#338)
    const integratedWay = valveShown && ['climatCircuitTwoDefrost', 'defrost', 'climatCircuitOneAndTwo'].includes(valve);
    const toIntegrated = waterFlowing && integratedWay;
    const toBuffer = waterFlowing && !dhwCharging && (!integratedWay || valve === 'climatCircuitOneAndTwo');
    const toDhw = waterFlowing && dhwCharging;
    const hasBuffer = v.buffer !== null;
    // Volume of the buffer: as configured in this device, else in the boiler of a hybrid
    const ownBufferSize = raw('heating.configuration.bufferCylinderSize', 'value');
    const bufferSize = ownBufferSize > 0 ? ownBufferSize : (partner && partner.bufferSize > 0 ? partner.bufferSize : null);
    const dhwNote = dhwCharging ? 'lädt' : (dhwOff ? 'aus' : (dhwCold ? 'kalt' : ''));
    // Valves draw each way as a triangle of its own; only the open ones take the colour
    const port = (open, d) => `<path class="hz-plant__part${open ? ' is-open' : ''}" d="${d}"/>`;
    const valveWays = {
        climateCircuitOne: 'Heiz-/Kühlkreis 1', heating: 'Heizen', cooling: 'Kühlen',
        domesticHotWater: 'Warmwasser', climateCircuitTwoDefrostDomesticHotWater: 'Warmwasser (Zwischenstellung)',
        climatCircuitTwoDefrost: 'Integrierter Pufferspeicher (Abtauen)', defrost: 'Abtauen',
        climatCircuitOneAndTwo: 'Heiz-/Kühlkreis 1 und integrierter Pufferspeicher',
        standby: 'Standby', off: 'Aus',
    };
    // 4/3-way valve: inlet from the heat pump on the left, the ways to the integrated buffer (down), to the
    // buffer (right) and over the top to the hot water; the open ones take the colour
    const dhwValve = valveShown ? `
        <g class="hz-plant__switch">
            <title>4/3-Wege-Ventil: ${valveWays[valve] || valve}</title>
            ${port(waterFlowing, `M${valveX - 12},92 L${valveX - 12},108 L${valveX},100 Z`)}
            ${port(toBuffer, `M${valveX + 12},92 L${valveX + 12},108 L${valveX},100 Z`)}
            ${port(toIntegrated, `M${valveX - 8},112 L${valveX + 8},112 L${valveX},100 Z`)}
            ${port(toDhw, `M${valveX - 8},88 L${valveX + 8},88 L${valveX},100 Z`)}
        </g>` : '';

    const gasState = gasActive
        ? (gasModulation !== null && gasModulation > 0 ? amount(gasModulation, '%', 0) : 'an')
        : (heater && heater.label ? heater.label : 'aus');
    const gasTitle = 'Gas-Brennwertgerät ' + (gasActive ? 'heizt' : 'aus') + (partner ? '. Gerät öffnen' : '');
    const gasBlock = `
        <g class="hz-plant__gas${gasActive ? ' is-on' : ''}">
            <title>${gasTitle}</title>
            <rect class="hz-plant__part" x="850" y="150" width="100" height="112" rx="8"/>
            <path class="hz-plant__plates" d="M866,172 H934 M866,182 H934 M866,192 H934"/>
            ${flame(886, 232, 0.8)}${flame(900, 228)}${flame(914, 232, 0.8)}
        </g>
        ${caption(908, 'Gas-Brennwertgerät', 138, 'start')}`;
    // Without gas: Zusatzheizung and heating rod as boxes on the supply. Alone each shows its state;
    // next to a Zusatzheizung the rod appears only while it heats, both boxes then move apart.
    const rodShown = rodKnown && (!heaterKnown || rodOn);
    const both = heaterKnown && rodShown;
    const heaterBox = (x, name, on, labelY, labelX = x + 16, title = `${name} ${on ? 'an' : 'aus'}`) => `
        <g class="hz-plant__heater${on ? ' is-on' : ''}">
            <title>${title}</title>
            <rect class="hz-plant__part" x="${x}" y="90" width="32" height="20" rx="3"/>
            <path class="hz-plant__mark" d="M${x + 4},100 L${x + 8},94 L${x + 13},106 L${x + 18},94 L${x + 23},106 L${x + 28},100"/>
        </g>
        <text class="hz-plant__note${on ? ' is-on' : ''}" x="${labelX}" y="${labelY}" text-anchor="middle">${name}${on ? ' an' : ''}</text>`;
    const heaterParts = (heaterKnown ? heaterBox(both ? 808 : 834, 'Zusatzheizung', heaterOn, 128) : '') +
        (rodShown ? (both ? heaterBox(856, 'Heizstab', rodOn, 146, 864, rodTitle) : heaterBox(834, 'Heizstab', rodOn, 128, 850, rodTitle)) : '');

    const hybridParts = hybrid ? `
        ${pipe('M780,100 H810', hpOut, waterFlowing)}
        ${pipe('M810,100 H888', gasBypass ? hpOut : '', gasBypass)}
        ${pipe('M810,100 V206 H850', gasThrough ? hpOut : '', gasThrough)}
        ${pipe('M900,150 V112', gasThrough ? gasOut : '', gasThrough)}
        ${pipe(`M912,100 H${valveX}`, supply, waterFlowing)}
        <circle class="hz-plant__joint" cx="810" cy="100" r="3"/>
        <g class="hz-plant__switch">
            <title>3-Wege-Mischventil: ${mixShare === null
                ? (gasThrough ? 'Heizwasser durch das Gas-Brennwertgerät' : 'Gas-Brennwertgerät umgangen')
                : `${fmt(mixShare, 0)} % vom Gas-Brennwertgerät, ${fmt(100 - mixShare, 0)} % an ihm vorbei`}</title>
            ${port(gasBypass, 'M888,92 L888,108 L900,100 Z')}
            ${port(waterFlowing, 'M912,92 L912,108 L900,100 Z')}
            ${port(gasThrough, 'M892,112 L908,112 L900,100 Z')}
        </g>
        ${mixShare !== null ? spot(900, 66, 'Mischer', amount(mixShare, '%', 0), { align: 'middle', series: 'secondary_heat_generator_mixer', title: 'Anteil vom Gas-Brennwertgerät am gemeinsamen Vorlauf (3-Wege-Mischventil)' }) : ''}
        ${partner ? `<a class="hz-plant__link" href="${partner.href}">${gasBlock}</a>` : gasBlock}
        ${spot(962, 170, 'Kessel', amount(gasSupply, '°C'), { title: 'Vorlauftemperatur Gas-Brennwertgerät' })}
        ${spot(962, 218, 'Brenner', gasState, { title: 'Brenner' + (gasModulation !== null ? ', Modulation' : '') })}
        ${rodOn ? `
            <g class="hz-plant__heater is-on">
                <title>Heizstab an</title>
                <rect class="hz-plant__part" x="990" y="90" width="32" height="20" rx="3"/>
                <path class="hz-plant__mark" d="M994,100 L998,94 L1003,106 L1008,94 L1013,106 L1018,100"/>
            </g>
            <text class="hz-plant__note is-on" x="1006" y="82" text-anchor="middle">Heizstab an</text>` : ''}
    ` : `
        ${pipe(`M780,100 H${valveX}`, supply, waterFlowing)}
        ${heaterParts}`;

    const water = `
        ${hybridParts}
        ${valveShown ? `
            ${pipe(`M${valveX},100 V190`, toIntegrated ? supply : '', toIntegrated)}
            ${pipe(`M${valveX},100 H${bufferX} V160`, toBuffer ? supply : '', toBuffer)}
            ${pipe(`M${valveX},100 V48 H${dhwX} V160`, toDhw ? supply : '', toDhw)}
            ${pipe(`M${valveX},255 V340`, toIntegrated ? back : '', toIntegrated)}
            ${pipe(`M${bufferX},340 H${valveX}`, toBuffer || toDhw ? back : '', toBuffer || toDhw)}` : `
            ${pipe(`M${bufferX},100 V160`, toBuffer ? supply : '', toBuffer)}
            ${dhwExists ? pipe(`M${bufferX},100 H${dhwX} V160`, toDhw ? supply : '', toDhw) : ''}`}
        ${pipe(`M${bufferX},290 V340`, toBuffer ? back : '', toBuffer)}
        ${dhwExists ? pipe(`M${dhwX},290 V340 H${bufferX}`, toDhw ? back : '', toDhw) : ''}
        ${dhwValve}
        ${pipe(`M${valveX},340 H780`, back, waterFlowing)}
        ${pumpSymbol(850, 340, pumpOn, 'Interne Pumpe')}
        ${valveShown ? tankIdu(valveX, 'Puffer', null, '', toIntegrated ? 'on' : '', 'integriert') : ''}
        ${hasBuffer
            ? tank(bufferX, 'Puffer', v.buffer, 'buffer_temp', toBuffer ? 'on' : '', '', bufferSize)
            : tank(bufferX, 'Heizkreis', v.circuitSupply, 'heating_circuit_0_supply_temp', toBuffer ? 'on' : '', '')}
        ${dhwExists ? tank(dhwX, 'Warmwasser', v.dhw, 'dhw_temp', dhwCharging ? 'on' : '', dhwNote) : ''}
        ${spot(790, 66, 'Vorlauf', amount(v.secondarySupply, '°C'), { series: 'hp_secondary_circuit_supply_temp', title: 'Vorlauftemperatur Sekundärkreis' })}
        ${hasBuffer ? spot(bufferX, 66, 'Heizkreis', amount(v.circuitSupply, '°C'), { align: 'middle', series: 'heating_circuit_0_supply_temp', title: 'Vorlauftemperatur Heizkreis 1' }) : ''}
        ${!hasBuffer && v.commonSupply !== null ? spot(bufferX + 44, 66, 'Gemeinsam', amount(v.commonSupply, '°C'), { align: 'middle', series: 'boiler_temp', title: 'Gemeinsame Vorlauftemperatur hinter ' + (hybrid ? 'dem Mischventil' : 'dem Heizstab') }) : ''}
        ${spot(800, 296, 'Rücklauf', amount(v.returnTemp, '°C'), { series: 'return_temp', title: 'Rücklauftemperatur' })}
        ${spot(850, 372, 'Pumpe', amount(v.pump, '%', 0), { align: 'middle', series: 'internal_pump_current', title: 'Drehzahl interne Pumpe' })}
        ${spot(bufferX + 32, 372, 'Durchfluss', amount(v.flow, 'l/h', 0), { align: 'middle', series: 'volumetric_flow', title: 'Volumenstrom' })}
        ${spot(dhwX + 22, 372, 'Druck', amount(v.pressure, 'bar'), { align: 'middle', series: 'pressure_supply', title: 'Anlagendruck' })}`;

    const label = 'Anlagenschema, ' + PLANT_SCHEMAS[schema] + ': Verdichter ' + (running ? (defrost ? 'taut ab' : 'läuft') : 'steht') +
        (hybrid ? ', Gas-Brennwertgerät ' + (gasActive ? 'heizt' : 'aus') : '') +
        (dhwCharging ? ', Warmwasser wird erwärmt' : '');

    return frame(1040 + wx + ix, label, outdoorUnit + source + refrigerant + water, [
        key('hot', 'Heißgas, Vorlauf'),
        key('warm', 'Flüssigkeit, Rücklauf'),
        key('cold', brine ? 'Verdampfung, Sole aus' : 'Verdampfung'),
        key('cool', brine ? 'Sauggas, Sole ein' : 'Sauggas'),
        key('', 'Kein Durchfluss'),
    ], running ? ' is-running' : '');
}

// Gas condensing boiler: burner under the heat exchanger, boiler pump, hydraulic separator if there
// is one, heating circuit and hot water store
function renderGasBoilerVisual(kf) {
    const { amount, num, spot, pipe, caption, pumpSymbol, flame, tank, zone, key, frame } = plantKit();
    const raw = (feature, property) => typeof rawFeatureProperty === 'function' ? rawFeatureProperty(feature, property) : null;

    const modulation = num(kf.burnerModulation);
    const burnerOn = raw('heating.burners.0', 'active') === true || (modulation || 0) > 0;
    const pumpStatus = raw('heating.boiler.pumps.internal', 'status');
    // The Vitodens 200 reports only the pump's target, not its current speed
    const pumpCurrent = num(kf.pumpInternal);
    const pumpTarget = raw('heating.boiler.pumps.internal.target', 'value');
    const pumpPercent = pumpCurrent !== null ? pumpCurrent : (typeof pumpTarget === 'number' ? pumpTarget : null);
    const pumpSeries = pumpCurrent !== null ? 'internal_pump_current' : (pumpPercent !== null ? 'internal_pump_target' : '');
    const pumpOn = pumpStatus === 'on' || (pumpPercent || 0) > 0 || burnerOn;
    // Return temperature and flow of the flow sensor: so far only the Vitodens 300-W has it
    const flowSensorReturn = raw('heating.sensors.temperature.allengra', 'value');
    const gasDay = raw('heating.gas.consumption.total', 'day');
    const gasToday = Array.isArray(gasDay) && typeof gasDay[0] === 'number' ? gasDay[0] : null;
    const dhwCharging = typeof isDhwCharging === 'function' && isDhwCharging(kf);
    const starts = raw('heating.burners.0.statistics', 'starts');
    const hours = raw('heating.burners.0.statistics', 'hours');
    const separator = raw('heating.sensors.temperature.hydraulicSeparator', 'value');
    const v = {
        outside: num(kf.outsideTemp),
        dampedOutside: num(kf.calculatedOutsideTemp),
        boiler: num(kf.boilerTemp),
        circuitSupply: num(kf.supplyTemp),
        returnTemp: num(kf.returnTemp) !== null ? num(kf.returnTemp) : (typeof flowSensorReturn === 'number' ? flowSensorReturn : null),
        flow: num(kf.volumetricFlow),
        pressure: num(kf.pressure),
        dhw: num(kf.dhwTemp),
    };
    const returnSeries = num(kf.returnTemp) !== null ? 'return_temp' : '';
    const dhwExists = v.dhw !== null;
    const hasSeparator = typeof separator === 'number';

    const supply = burnerOn ? 'hot' : (pumpOn ? 'warm' : '');
    const back = pumpOn ? 'warm' : '';
    const toCircuit = pumpOn && !dhwCharging;
    const toDhw = pumpOn && dhwCharging;
    const circuitX = 640;
    const dhwX = 728;

    // Heat exchanger: the water rises from the return (bottom right) in passes to the supply (top right)
    let exchanger = 'M308,340 H262 V244';
    for (let k = 0; k <= 5; k++) {
        const y = 244 - k * 24;
        const end = k % 2 === 0 ? 74 : 262;
        exchanger += ` H${end}`;
        if (k < 5) exchanger += ` A12,12 0 0 ${k % 2 === 0 ? 1 : 0} ${end},${y - 24}`;
    }
    exchanger += ' V100 H308';

    const burnerText = burnerOn ? (modulation !== null ? amount(modulation, '%', 0) : 'an') : 'aus';
    const whole = (value) => Math.round(value).toLocaleString('de-DE');
    const statistics = [
        typeof starts === 'number' ? whole(starts) + ' Starts' : null,
        typeof hours === 'number' ? whole(hours) + ' h' : null,
    ].filter(Boolean).join(' · ');

    const boiler = `
        ${zone('Gas-Brennwertgerät', 8, 300)}
        ${pipe(exchanger, pumpOn ? supply : '', pumpOn, false, true)}
        <g class="hz-plant__burner${burnerOn ? ' is-on' : ''}">
            <title>Brenner ${burnerOn ? 'an' : 'aus'}</title>
            ${[110, 140, 170, 200, 230].map(x => flame(x, 284, 0.9)).join('')}
            <rect class="hz-plant__part" x="92" y="300" width="156" height="8" rx="3"/>
        </g>
        ${spot(26, 76, 'Gas heute', amount(gasToday, 'm³'), { title: 'Gasverbrauch heute, Heizen und Warmwasser' })}
        ${spot(26, 336, 'Brenner', burnerText, { series: 'burner_modulation', title: 'Brenner' + (modulation !== null ? ', Modulation' : '') })}
        ${statistics ? `<text class="hz-plant__label" x="26" y="384"><title>Brennerstarts und Betriebsstunden</title>${statistics}</text>` : ''}`;

    const right = hasSeparator ? 480 : 308;
    const pumpText = pumpOn ? ((pumpPercent || 0) > 0 ? amount(pumpPercent, '%', 0) : 'an') : 'aus';
    const water = `
        ${hasSeparator ? `
            ${pipe('M308,100 H452', supply, pumpOn)}
            ${pipe('M452,340 H308', back, pumpOn)}
            <g><title>Hydraulische Weiche</title>
                <rect class="hz-plant__part" x="452" y="84" width="28" height="272" rx="6"/>
            </g>
            ${spot(492, 210, 'Weiche', amount(separator, '°C'), { title: 'Temperatur hydraulische Weiche' })}
            ${caption(466, 'Hydraulische Weiche')}
        ` : ''}
        ${pipe(`M${right},100 H${circuitX} V160`, toCircuit ? supply : '', toCircuit)}
        ${dhwExists ? pipe(`M${circuitX},100 H${dhwX} V160`, toDhw ? supply : '', toDhw) : ''}
        ${pipe(`M${circuitX},290 V340 H${right}`, toCircuit ? back : '', toCircuit)}
        ${dhwExists ? pipe(`M${dhwX},290 V340 H${circuitX}`, toDhw ? back : '', toDhw) : ''}
        ${pumpSymbol(360, 340, pumpOn, 'Kesselpumpe ' + (pumpOn ? 'an' : 'aus'))}
        ${spot(360, 372, 'Pumpe', pumpText, {
            align: 'middle', series: pumpSeries, title: 'Kesselpumpe' + (pumpCurrent === null && pumpPercent !== null ? ', Sollwert' : '') })}
        ${spot(320, 250, 'Volumenstrom', amount(v.flow, 'l/h', 0), { series: 'volumetric_flow', title: 'Volumenstrom im Kesselkreis' })}
        ${tank(circuitX, 'Heizkreis', v.circuitSupply, 'heating_circuit_0_supply_temp', toCircuit && burnerOn ? 'on' : '', '')}
        ${dhwExists ? tank(dhwX, 'Warmwasser', v.dhw, 'dhw_temp', dhwCharging ? 'on' : '', dhwCharging ? 'lädt' : '') : ''}
        ${spot(320, 66, 'Vorlauf', amount(v.boiler, '°C'), { series: 'boiler_temp', title: 'Vorlauftemperatur Gas-Brennwertgerät (Kessel)' })}
        ${spot(320, 296, 'Rücklauf', amount(v.returnTemp, '°C'), { series: returnSeries, title: 'Rücklauftemperatur' })}
        ${spot(872, 66, 'Außen', amount(v.outside, '°C'), { align: 'end', series: 'outside_temp', title: 'Außentemperatur' })}
        ${spot(872, 104, 'Außen gedämpft', amount(v.dampedOutside, '°C'), { align: 'end', series: 'calculated_outside_temp', title: 'Gedämpfte Außentemperatur, nach ihr richtet sich die Heizkurve' })}
        ${spot(872, 372, 'Druck', amount(v.pressure, 'bar'), { align: 'end', series: 'pressure_supply', title: 'Anlagendruck' })}`;

    const label = 'Anlagenschema, Gas-Brennwertgerät: Brenner ' + (burnerOn ? 'an' : 'aus') +
        (dhwCharging ? ', Warmwasser wird erwärmt' : '');
    return frame(880, label, boiler + water, [
        key('hot', 'Vorlauf, Brenner an'),
        key('warm', 'Rücklauf, Vorlauf ohne Brenner'),
        key('', 'Kein Durchfluss'),
    ], burnerOn ? ' is-running' : '');
}

// A value in the diagram opens its series in the history chart, like the small curves do
function openPlantSeries(column) {
    if (typeof focusTemperatureSeries !== 'function') return;
    focusTemperatureSeries(column);
    const history = document.getElementById('verlauf');
    if (history) history.scrollIntoView({ block: 'start' });
}

// Draws the diagram again in place, e.g. once the values of the gas boiler of a hybrid have arrived
function refreshPlantDiagram() {
    const card = document.querySelector('.hz-diagramcard');
    if (!card || !window.currentDeviceInfo || !window.currentKeyFeatures || typeof renderPlantDiagram !== 'function') return;
    const html = renderPlantDiagram(window.currentDeviceInfo, window.currentKeyFeatures);
    if (html) card.outerHTML = html;
}

document.addEventListener('click', (event) => {
    const value = event.target.closest && event.target.closest('.hz-plant [data-series]');
    if (value) openPlantSeries(value.dataset.series);
});

document.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const value = event.target.closest && event.target.closest('.hz-plant [data-series]');
    if (!value) return;
    event.preventDefault();
    openPlantSeries(value.dataset.series);
});
