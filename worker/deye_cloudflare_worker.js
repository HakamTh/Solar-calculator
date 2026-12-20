// Cloudflare Worker: Deye Cloud Proxy (Telemetry + Grid Voltage + Grid Charge Ampere + Reports)
// Environment Variables (Secrets) in Cloudflare Worker Settings:
//   DEYE_APP_ID, DEYE_APP_SECRET, DEYE_EMAIL, DEYE_PASSWORD, ADMIN_PIN
// Optional: DEYE_BASE_URL, DEYE_STATION_ID, DEYE_DEVICE_SN, MAX_GRID_AMPERE (default 125)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Pin',
      'Cache-Control': 'no-store',
    },
  });
}

function withModbusCrc(bytes) {
  let crc = 0xFFFF;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc & 1) ? ((crc >>> 1) ^ 0xA001) : (crc >>> 1);
  }
  return [...bytes, crc & 0xFF, (crc >> 8) & 0xFF].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('');
}

function buildModbusRead03(slave, reg, count = 1) {
  return withModbusCrc([slave, 0x03, (reg >> 8) & 0xFF, reg & 0xFF, (count >> 8) & 0xFF, count & 0xFF]);
}

function buildModbusWrite10(slave, reg, value) {
  return withModbusCrc([slave, 0x10, (reg >> 8) & 0xFF, reg & 0xFF, 0x00, 0x01, 0x02, (value >> 8) & 0xFF, value & 0xFF]);
}

function buildModbusWrite06(slave, reg, value) {
  return withModbusCrc([slave, 0x06, (reg >> 8) & 0xFF, reg & 0xFF, (value >> 8) & 0xFF, value & 0xFF]);
}

function parseModbusReadList(raw, expectedCount, sentHex = '') {
  if (!raw) return null;
  const clean = String(raw).replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  if (!clean || clean === sentHex) return null;
  if (clean.length >= 10 && clean.slice(2, 4) === '03') {
    const byteCount = parseInt(clean.slice(4, 6), 16);
    if (byteCount >= 2 && (!expectedCount || byteCount === expectedCount * 2) && clean.length >= 6 + byteCount * 2) {
      const dataHex = clean.slice(6, 6 + byteCount * 2);
      const vals = [];
      for (let i = 0; i + 4 <= dataHex.length; i += 4) vals.push(parseInt(dataHex.slice(i, i + 4), 16));
      if (vals.length) return vals;
    }
  }
  return null;
}

async function pollOrder(baseUrl, authHeaders, orderId, maxAttempts = 6) {
  let lastData = null;
  for (let i = 0; i < maxAttempts; i++) {
    await sleep(1200);
    const ordRes = await fetch(`${baseUrl}/v1.0/order/${encodeURIComponent(orderId)}`, { method: 'GET', headers: authHeaders });
    lastData = await ordRes.json();
    const st = lastData?.status;
    if (st === 666 || st === 400 || st === 500) return lastData;
  }
  return lastData;
}

async function modbusReadBlock(baseUrl, authHeaders, deviceSn, startReg, count = 1) {
  const sentHex = buildModbusRead03(1, startReg, count);
  const res = await fetch(`${baseUrl}/v1.0/order/customControl`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ deviceSn, content: sentHex, timeoutSeconds: 20 }),
  });
  const data = await res.json();
  if (!data.orderId) return { ok: false, error: data.msg || 'cmd_failed' };
  const ord = await pollOrder(baseUrl, authHeaders, data.orderId, 6);
  if (ord?.status === 666) {
    const vals = parseModbusReadList(ord.analysisResult, count, sentHex) || parseModbusReadList(ord.orderResult, count, sentHex);
    if (vals && vals.length) return { ok: true, values: vals, value: vals[0], orderId: data.orderId };
    return { ok: false, error: `ana:${ord.analysisResult ?? ''}|res:${ord.orderResult ?? ''}` };
  }
  return { ok: false, error: ord?.msg || ord?.error || `status:${ord?.status}` };
}

async function detectGridAmpereRegister(baseUrl, authHeaders, deviceSn) {
  const diag = [];
  for (const reg of [230, 128]) {
    const r = await modbusReadBlock(baseUrl, authHeaders, deviceSn, reg, 1);
    if (r.ok && r.value >= 0 && r.value <= 300) return { ok: true, reg, value: r.value, orderId: r.orderId };
    diag.push(`${reg}:${r.ok ? r.value : r.error}`);
  }
  const matches = [];
  for (const start of [225, 320]) {
    const blk = await modbusReadBlock(baseUrl, authHeaders, deviceSn, start, 16);
    if (blk.ok) {
      blk.values.forEach((v, idx) => {
        if (v > 0 && v <= 300) matches.push(`${start + idx}=${v}`);
      });
    } else {
      diag.push(`blk${start}:${blk.error}`);
    }
  }
  return {
    ok: false,
    error: `لم يُعثر على السجل تلقائياً (${diag.join(', ')}${matches.length ? ' | مرشحات: ' + matches.join(', ') : ''})`,
  };
}

function extractGridVoltage(dataList) {
  if (!Array.isArray(dataList)) return null;
  const priorityKeys = ['gridvoltagel1l2', 'gridvoltagel1', 'gridvoltage', 'grid_voltage', 'grid_voltage_l1', 'grid voltage', 'gridvoltagev', 'av1', 'ua'];
  for (const pk of priorityKeys) {
    const match = dataList.find((item) => String(item.key || '').trim().toLowerCase() === pk);
    if (match && match.value !== undefined && match.value !== null && match.value !== '') {
      const num = parseFloat(match.value);
      if (Number.isFinite(num) && num >= 0) return Math.round(num * 10) / 10;
    }
  }
  const fallback = dataList.find((item) => {
    const k = String(item.key || '').toLowerCase();
    const u = String(item.unit || '').trim().toUpperCase();
    return u === 'V' && k.includes('grid') &&
      !k.includes('pv') && !k.includes('dc') && !k.includes('bat') && !k.includes('gen') && !k.includes('bus') && !k.includes('load');
  });
  if (fallback && fallback.value !== undefined && fallback.value !== null) {
    const num = parseFloat(fallback.value);
    if (Number.isFinite(num) && num >= 0) return Math.round(num * 10) / 10;
  }
  return null;
}

async function getDeviceSn(baseUrl, authHeaders, stationId, envSn) {
  if (envSn && String(envSn).trim()) return String(envSn).trim();
  const res = await fetch(`${baseUrl}/v1.0/station/device`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ stationIds: [stationId], page: 1, size: 20 }),
  });
  const data = await res.json();
  const list = data.deviceListItems || data.deviceList || [];
  if (!Array.isArray(list) || !list.length) return null;
  const inv = list.find((d) => String(d.deviceType || '').toUpperCase() === 'INVERTER') || list[0];
  return inv?.deviceSn || null;
}

function addDaysYmd(ymd, days) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function itemYmd(it) {
  if (!it || !it.year || !it.month || !it.day) return '';
  return `${it.year}-${String(it.month).padStart(2, '0')}-${String(it.day).padStart(2, '0')}`;
}

async function fetchStationHistory(baseUrl, authHeaders, stationId, granularity, startAt, endAt) {
  const res = await fetch(`${baseUrl}/v1.0/station/history`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ stationId, granularity, startAt, endAt }),
  });
  return res.json();
}

async function fetchDailyHistoryRow(baseUrl, authHeaders, stationId, dateStr) {
  const nextStr = addDaysYmd(dateStr, 1);
  let hist = await fetchStationHistory(baseUrl, authHeaders, stationId, 2, dateStr, nextStr).catch(() => null);
  let items = hist?.stationDataItems || [];
  if (!items.length) {
    hist = await fetchStationHistory(baseUrl, authHeaders, stationId, 1, dateStr, nextStr).catch(() => null);
    items = hist?.stationDataItems || [];
  }
  return items.find((it) => itemYmd(it) === dateStr) || items[0] || null;
}

async function fetchDailyHistoryRangeMerged(baseUrl, authHeaders, stationId, startAt, endAt) {
  const map = new Map();
  let cur = startAt;
  while (cur <= endAt) {
    // Chunk into max 25-day windows to avoid Deye OpenAPI's 31-day granularity=2 empty response bug
    let chunkEnd = addDaysYmd(cur, 24);
    if (chunkEnd > endAt) chunkEnd = endAt;
    const queryEnd = addDaysYmd(chunkEnd, 1);
    let hist = await fetchStationHistory(baseUrl, authHeaders, stationId, 2, cur, queryEnd);
    let items = hist?.stationDataItems || [];
    if (!items.length) {
      hist = await fetchStationHistory(baseUrl, authHeaders, stationId, 1, cur, queryEnd);
      items = hist?.stationDataItems || [];
    }
    for (const it of items) {
      const d = itemYmd(it);
      if (d && d >= cur && d <= chunkEnd) map.set(d, it);
    }
    cur = addDaysYmd(chunkEnd, 1);
  }
  return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0])).map((e) => e[1]);
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return jsonResponse({ ok: true });
    const baseUrl = (env.DEYE_BASE_URL || 'https://eu1-developer.deyecloud.com').replace(/\/+$/, '');
    if (!env.DEYE_APP_ID || !env.DEYE_APP_SECRET || !env.DEYE_EMAIL || !env.DEYE_PASSWORD) {
      return jsonResponse({ ok: false, error: 'Missing Deye Cloud environment variables' }, 500);
    }
    try {
      const url = new URL(request.url);
      let body = {};
      if (request.method === 'POST') {
        try { body = await request.json(); } catch (e) { body = {}; }
      }
      const action = body.action || url.searchParams.get('action') || 'status';
      const reqPin = String(request.headers.get('X-Admin-Pin') || body.pin || url.searchParams.get('pin') || '').trim();

      if (action === 'set_grid_ampere' || action === 'read_grid_ampere') {
        if (!env.ADMIN_PIN) return jsonResponse({ ok: false, error: 'المتغير السري ADMIN_PIN غير مضاف في إعدادات Cloudflare' }, 403);
        if (!reqPin || reqPin !== String(env.ADMIN_PIN).trim()) return jsonResponse({ ok: false, error: 'أدخل رمز PIN الصحيح في الإعدادات أولاً' }, 403);
      }

      const passwordHash = await sha256Hex(env.DEYE_PASSWORD);
      const tokenRes = await fetch(`${baseUrl}/v1.0/account/token?appId=${encodeURIComponent(env.DEYE_APP_ID)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appSecret: env.DEYE_APP_SECRET, email: env.DEYE_EMAIL, password: passwordHash }),
      });
      const tokenData = await tokenRes.json();
      if (!tokenData.accessToken) return jsonResponse({ ok: false, error: tokenData.msg || 'Failed to authenticate with Deye Cloud' }, 401);

      const authHeaders = { 'Content-Type': 'application/json', 'Authorization': `bearer ${tokenData.accessToken}` };
      let stationId = env.DEYE_STATION_ID ? Number(env.DEYE_STATION_ID) : null;
      if (!stationId) {
        const listRes = await fetch(`${baseUrl}/v1.0/station/list`, {
          method: 'POST', headers: authHeaders, body: JSON.stringify({ page: 1, size: 10 }),
        });
        const listData = await listRes.json();
        if (!listData.stationList || !listData.stationList.length) return jsonResponse({ ok: false, error: 'No station found on this Deye account' }, 404);
        stationId = listData.stationList[0].id;
      }

      if (action === 'report_day') {
        const dateStr = String(body.date || url.searchParams.get('date') || '').trim();
        const startTs = Number(body.startTimestamp || url.searchParams.get('startTimestamp'));
        const endTs = Number(body.endTimestamp || url.searchParams.get('endTimestamp'));
        if (!dateStr || !Number.isFinite(startTs) || !Number.isFinite(endTs)) {
          return jsonResponse({ ok: false, error: 'Missing date or timestamps' }, 400);
        }
        const [pwrRes, dayItem] = await Promise.all([
          fetch(`${baseUrl}/v1.0/station/history/power`, {
            method: 'POST', headers: authHeaders,
            body: JSON.stringify({ stationId, startTimestamp: Math.floor(startTs), endTimestamp: Math.floor(endTs) }),
          }).then((r) => r.json()),
          fetchDailyHistoryRow(baseUrl, authHeaders, stationId, dateStr),
        ]);
        const points = (pwrRes?.stationDataItems || []).map((p) => ({
          t: Number(p.timeStamp),
          gen: p.generationPower ?? 0,
          con: p.consumptionPower ?? 0,
          pur: p.purchasePower ?? 0,
          soc: p.batterySOC ?? null,
        }));
        return jsonResponse({ ok: true, stationId, date: dateStr, points, summary: dayItem });
      }

      if (action === 'report_period') {
        const granularity = Number(body.granularity || url.searchParams.get('granularity') || 2);
        const startAt = String(body.startAt || url.searchParams.get('startAt') || '').trim();
        let endAt = String(body.endAt || url.searchParams.get('endAt') || '').trim();
        if (!startAt || !endAt) return jsonResponse({ ok: false, error: 'Missing startAt or endAt' }, 400);
        const todayYmd = new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
        if (granularity === 2 && /^\d{4}-\d{2}-\d{2}$/.test(endAt) && endAt > todayYmd) {
          endAt = todayYmd;
        }
        if (startAt > endAt) return jsonResponse({ ok: true, stationId, granularity, items: [] });
        let items = [];
        if (granularity === 2 && /^\d{4}-\d{2}-\d{2}$/.test(startAt) && /^\d{4}-\d{2}-\d{2}$/.test(endAt)) {
          items = await fetchDailyHistoryRangeMerged(baseUrl, authHeaders, stationId, startAt, endAt);
        } else {
          const histData = await fetchStationHistory(baseUrl, authHeaders, stationId, granularity, startAt, endAt);
          items = histData?.stationDataItems || [];
        }
        return jsonResponse({ ok: true, stationId, granularity, items });
      }

      if (action === 'read_grid_ampere') {
        const deviceSn = await getDeviceSn(baseUrl, authHeaders, stationId, env.DEYE_DEVICE_SN);
        if (!deviceSn) return jsonResponse({ ok: false, error: 'لم يتم العثور على رقم الإنفرتر (deviceSn)' }, 404);
        const readRes = await fetch(`${baseUrl}/v1.0/strategy/dynamicControl/read`, {
          method: 'POST', headers: authHeaders, body: JSON.stringify({ deviceSn }),
        });
        const readData = await readRes.json();
        if (readData.orderId) {
          for (let i = 0; i < 5; i++) {
            await sleep(1200);
            const pollRes = await fetch(`${baseUrl}/v1.0/strategy/dynamicControl/readResult`, {
              method: 'POST', headers: authHeaders, body: JSON.stringify({ orderId: readData.orderId }),
            });
            const pollData = await pollRes.json();
            if (pollData.gridChargeAmpere !== undefined && pollData.gridChargeAmpere !== null) {
              return jsonResponse({ ok: true, deviceSn, orderId: readData.orderId, gridChargeAmpere: Number(pollData.gridChargeAmpere), method: 'dynamicControl' });
            }
          }
          return jsonResponse({ ok: false, error: 'انتهت مهلة القراءة من الإنفرتر، حاول مرة أخرى', orderId: readData.orderId }, 504);
        }
        const detected = await detectGridAmpereRegister(baseUrl, authHeaders, deviceSn);
        if (!detected.ok) return jsonResponse({ ok: false, error: detected.error }, 502);
        return jsonResponse({ ok: true, deviceSn, orderId: detected.orderId, gridChargeAmpere: detected.value, register: detected.reg, method: 'modbus' });
      }

      if (action === 'set_grid_ampere') {
        const rawAmp = body.value ?? body.gridChargeAmpere ?? url.searchParams.get('value');
        const ampereInt = Math.round(Number(rawAmp));
        const maxAmp = Number(env.MAX_GRID_AMPERE) > 0 ? Math.round(Number(env.MAX_GRID_AMPERE)) : 125;
        if (!Number.isFinite(ampereInt) || ampereInt < 0 || ampereInt > maxAmp) return jsonResponse({ ok: false, error: `الحد الأقصى لشحن الشبكة هو ${maxAmp} أمبير.` }, 400);
        const deviceSn = await getDeviceSn(baseUrl, authHeaders, stationId, env.DEYE_DEVICE_SN);
        if (!deviceSn) return jsonResponse({ ok: false, error: 'لم يتم العثور على رقم الإنفرتر (deviceSn)' }, 404);
        const writeRes = await fetch(`${baseUrl}/v1.0/strategy/dynamicControl`, {
          method: 'POST', headers: authHeaders, body: JSON.stringify({ deviceSn, gridChargeAmpere: ampereInt }),
        });
        const writeData = await writeRes.json();
        if (writeData.orderId) {
          const ord = await pollOrder(baseUrl, authHeaders, writeData.orderId, 5);
          if (ord?.status === 400 || ord?.status === 500) return jsonResponse({ ok: false, error: ord?.error || 'فشل تنفيذ الأمر على الإنفرتر', orderId: writeData.orderId, status: ord.status }, 502);
          return jsonResponse({ ok: true, deviceSn, orderId: writeData.orderId, status: ord?.status ?? null, gridChargeAmpere: ampereInt, method: 'dynamicControl' });
        }

        const detected = await detectGridAmpereRegister(baseUrl, authHeaders, deviceSn);
        if (!detected.ok) return jsonResponse({ ok: false, error: detected.error }, 502);
        const targetReg = detected.reg;

        let customRes = await fetch(`${baseUrl}/v1.0/order/customControl`, {
          method: 'POST', headers: authHeaders,
          body: JSON.stringify({ deviceSn, content: buildModbusWrite10(1, targetReg, ampereInt), timeoutSeconds: 20 }),
        });
        let customData = await customRes.json();
        let ord = customData.orderId ? await pollOrder(baseUrl, authHeaders, customData.orderId, 6) : null;

        if (!customData.orderId || ord?.status === 400 || ord?.status === 500) {
          customRes = await fetch(`${baseUrl}/v1.0/order/customControl`, {
            method: 'POST', headers: authHeaders,
            body: JSON.stringify({ deviceSn, content: buildModbusWrite06(1, targetReg, ampereInt), timeoutSeconds: 20 }),
          });
          customData = await customRes.json();
          if (!customData.orderId) return jsonResponse({ ok: false, error: customData.msg || 'تعذر إرسال أمر التعديل للإنفرتر' }, 502);
          ord = await pollOrder(baseUrl, authHeaders, customData.orderId, 6);
        }
        if (ord?.status === 400 || ord?.status === 500) return jsonResponse({ ok: false, error: ord?.error || 'فشل تنفيذ الأمر على الإنفرتر', orderId: customData.orderId, status: ord.status }, 502);

        const verify = await modbusReadBlock(baseUrl, authHeaders, deviceSn, targetReg, 1);
        if (verify.ok && verify.value !== ampereInt) {
          return jsonResponse({ ok: false, error: `تم إرسال الأمر ولكن القيمة بقيت ${verify.value} A على الإنفرتر`, register: targetReg }, 502);
        }
        return jsonResponse({ ok: true, deviceSn, orderId: customData.orderId, status: ord?.status ?? null, gridChargeAmpere: verify.ok ? verify.value : ampereInt, register: targetReg, method: 'modbus' });
      }

      const latestRes = await fetch(`${baseUrl}/v1.0/station/latest`, {
        method: 'POST', headers: authHeaders, body: JSON.stringify({ stationId }),
      });
      const latestData = await latestRes.json();
      if (latestData.batterySOC === undefined || latestData.batterySOC === null) return jsonResponse({ ok: false, error: latestData.msg || 'batterySOC not available' }, 502);

      let deviceSn = null;
      let gridVoltageV = null;
      let dailySummary = null;
      const todayStr = String(body.today || url.searchParams.get('today') || new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10));

      try {
        deviceSn = await getDeviceSn(baseUrl, authHeaders, stationId, env.DEYE_DEVICE_SN);
        const [devData, d] = await Promise.all([
          deviceSn
            ? fetch(`${baseUrl}/v1.0/device/latest`, {
                method: 'POST', headers: authHeaders, body: JSON.stringify({ deviceList: [deviceSn], deviceType: 'INVERTER' }),
              }).then((r) => r.json())
            : Promise.resolve(null),
          fetchDailyHistoryRow(baseUrl, authHeaders, stationId, todayStr),
        ]);
        if (devData) gridVoltageV = extractGridVoltage(devData?.deviceDataList?.[0]?.dataList);
        if (d) {
          dailySummary = {
            production: d.generationValue ?? null,
            purchase: d.purchaseValue ?? null,
            charging: d.chargeValue ?? null,
            discharging: d.dischargeValue ?? null,
            consumption: d.consumptionValue ?? null,
          };
        }
      } catch (e) {}

      return jsonResponse({
        ok: true,
        stationId,
        deviceSn,
        batterySOC: latestData.batterySOC,
        batteryPowerW: latestData.batteryPower ?? null,
        chargePowerW: latestData.chargePower ?? null,
        dischargePowerW: latestData.dischargePower ?? null,
        generationPowerW: latestData.generationPower ?? null,
        consumptionPowerW: latestData.consumptionPower ?? null,
        wirePowerW: latestData.wirePower ?? null,
        gridVoltageV,
        dailySummary,
        lastUpdateTime: latestData.lastUpdateTime ?? null,
      });
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message || 'Unexpected error' }, 500);
    }
  },
};