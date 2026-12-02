import crypto from 'crypto';

// Supabase intoarce cel mult 1000 de randuri pe cerere. Un elev care joaca mult
// (180+ jocuri pe zi) depaseste usor limita in 90 de zile, iar zilele mai vechi
// ar lipsi din streak. Citim pe pagini, cele mai noi primele.
async function pagedFetch(url, headers) {
  let rows = [];
  for (let off = 0; off < 50000; off += 1000) {
    const r = await fetch(`${url}&order=played_at.desc&limit=1000&offset=${off}`, { headers });
    if (!r.ok) return { ok: false, status: r.status, json: async () => [] };
    const page = await r.json();
    rows = rows.concat(page);
    if (page.length < 1000) break;
  }
  return { ok: true, status: 200, json: async () => rows };
}

// ── JWT (aceeasi verificare ca in add-xp.js / student-of-month.js) ──
function base64urlBuffer(buf) {
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function verifyJWT(token, secret) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, sig] = parts;
  const expected = base64urlBuffer(
    crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest()
  );
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
  } catch (e) { return null; }
  if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload;
}

// La fiecare 7 zile de streak la rand (jucat un joc SAU trimis o inregistrare,
// SAU o zi acoperita cu un Freeze), elevul primeste un bonus de monede, care
// CRESTE la fiecare prag: 7 zile = 20, 14 zile = 25, 21 zile = 30, 28 zile = 35,
// si tot asa (+STREAK_INCREMENT la fiecare 7 zile). Se acorda o singura data
// per prag, verificat mereu server-side.
const STREAK_BASE_COINS = 20;
const STREAK_INCREMENT = 5;

// ── Ziua locala (Romania), ca streak-ul sa se calculeze pe zile calendaristice
// din perspectiva Romaniei, nu din UTC ──
const TZ = 'Europe/Bucharest';
function ymdInTZ(date) {
  const dtf = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
  return dtf.format(date);
}
function addDaysYmd(ymd, days) {
  const d = new Date(ymd + 'T12:00:00Z'); // amiaza UTC, ca sa evitam probleme de DST la +/- o zi
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const SB_URL = process.env.SUPABASE_URL || 'https://crmojukeiljterfrzybm.supabase.co';
  const SERVICE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const JWT_SECRET = (process.env.SUPABASE_JWT_SECRET || '').trim();
  if (!SERVICE_KEY || !JWT_SECRET) return res.status(500).json({ error: 'Server not configured' });

  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const payload = verifyJWT(bearer, JWT_SECRET);
  if (!payload || !payload.student_id) return res.status(401).json({ error: 'Invalid token' });

  const sbHeaders = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' };

  try {
    // Recalculam streak-ul din sursele reale (practice_logs + game_scores +
    // zilele acoperite cu Freeze) — nu avem niciodata incredere in ce trimite
    // telefonul elevului.
    // 400 de zile (ca în aplicație). Cu doar 90, la seriile de ~90 de zile streak-ul calculat aici
    // ieșea mai mic decât cel deja răsplătit → award_streak_coins o lua de la zero și plătea din nou
    // toate bonusurile (570 de monede — Elisa Axinte, Levi Grosu, Noah Ciobanu etc., 01–02.12.2026).
    const since = new Date();
    since.setDate(since.getDate() - 400);
    const [prRes, gsRes, fzRes, stRes] = await Promise.all([
      // Folosim last_activity_at (ultima data cand elevul a trimis o
      // inregistrare, chiar daca randul saptamanii fusese creat mai devreme),
      // cu fallback pe created_at pentru randurile vechi care nu-l au inca —
      // vezi practice_logs_last_activity_migration.sql pentru de ce.
      fetch(`${SB_URL}/rest/v1/practice_logs?student_id=eq.${payload.student_id}&type=eq.clip&select=created_at,last_activity_at&or=(created_at.gte.${since.toISOString()},last_activity_at.gte.${since.toISOString()})`, { headers: sbHeaders }),
      pagedFetch(`${SB_URL}/rest/v1/game_scores?student_id=eq.${payload.student_id}&select=played_at&played_at=gte.${since.toISOString()}`, sbHeaders),
      fetch(`${SB_URL}/rest/v1/streak_freezes?student_id=eq.${payload.student_id}&select=date`, { headers: sbHeaders }),
      fetch(`${SB_URL}/rest/v1/students?id=eq.${payload.student_id}&select=name,freeze_count,freeze_offer_dismissed_for_day,freeze_rescue_dates,freeze_rescue_until,in_top5,monthly_xp,teacher_id`, { headers: sbHeaders }),
    ]);
    if (!prRes.ok || !gsRes.ok || !fzRes.ok || !stRes.ok) {
      console.error('streak-bonus: Supabase query failed', prRes.status, gsRes.status, fzRes.status, stRes.status);
      return res.status(502).json({ error: 'Supabase request failed' });
    }
    const prRows = await prRes.json();
    const gsRows = await gsRes.json();
    const fzRows = await fzRes.json();
    const stRows = await stRes.json();
    const student = Array.isArray(stRows) ? stRows[0] : null;
    if (!student) return res.status(404).json({ error: 'Student not found' });

    const daySet = new Set();
    prRows.forEach(p => { if (p.created_at) daySet.add(ymdInTZ(new Date(p.created_at))); });
    gsRows.forEach(g => { if (g.played_at) daySet.add(ymdInTZ(new Date(g.played_at))); });
    fzRows.forEach(f => { if (f.date) daySet.add(f.date); });

    const todayYmd = ymdInTZ(new Date());
    const yesterdayYmd = addDaysYmd(todayYmd, -1);

    let curStreak = 0;
    {
      let cursorYmd = todayYmd;
      if (!daySet.has(cursorYmd)) cursorYmd = addDaysYmd(cursorYmd, -1);
      while (daySet.has(cursorYmd)) {
        curStreak++;
        cursorYmd = addDaysYmd(cursorYmd, -1);
      }
    }

    // Cea mai recenta zi (dinspre azi inspre trecut) care e in daySet,
    // INDIFERENT daca lantul curent e intrerupt intre ea si azi. ATENTIE:
    // nu se calculeaza in bucla de mai sus — acolo variabila s-ar suprascrie
    // la fiecare pas si ar ramane cu cea mai VECHE zi din lantul curent (nu
    // cea mai recenta), ceea ce facea sa apara un gap fals pentru orice elev
    // cu un streak activ de 2+ zile (bug confirmat — vezi raportul Petronela
    // Rusu / Simon Grosu / Patric Lozneanu, 16.09.2026).
    let mostRecentCoveredDay = null;
    {
      let cursorYmd = todayYmd;
      for (let i = 0; i < 90; i++) {
        if (daySet.has(cursorYmd)) { mostRecentCoveredDay = cursorYmd; break; }
        cursorYmd = addDaysYmd(cursorYmd, -1);
      }
    }

    // Gap-ul = zile ratate, complet trecute (nu include azi), de dupa ultima
    // zi acoperita. Daca elevul e activ azi sau a fost activ ieri, nu exista
    // niciun gap de propus.
    // Ziua de dinaintea pauzei: dacă elevul a jucat deja AZI (dar nu și ieri), pauza e
    // între ultima zi acoperită de dinainte de azi și azi. Înainte, după prima activitate
    // de azi pauza nu mai era văzută deloc — elevul care intra direct într-un joc pierdea
    // seria fără să fie întrebat de Freeze (ex. Levi Grosu, 27.10.2026).
    let anchorDay = mostRecentCoveredDay;
    if (anchorDay === todayYmd && !daySet.has(yesterdayYmd)) {
      anchorDay = null;
      let c = addDaysYmd(todayYmd, -2);
      for (let i = 0; i < 90; i++) { if (daySet.has(c)) { anchorDay = c; break; } c = addDaysYmd(c, -1); }
    }
    let gapDays = 0;
    let gapStartDay = null;
    if (anchorDay && anchorDay < yesterdayYmd) {
      gapStartDay = addDaysYmd(anchorDay, 1);
      let d = gapStartDay;
      while (d <= yesterdayYmd) { gapDays++; d = addDaysYmd(d, 1); }
    } else if (!mostRecentCoveredDay) {
      // Nu are nicio activitate deloc inregistrata — nimic de oferit.
      gapDays = 0;
    }

    const freezeCount = student.freeze_count || 0;
    const alreadyDismissedForThisGap = student.freeze_offer_dismissed_for_day && anchorDay && student.freeze_offer_dismissed_for_day === anchorDay;
    const showGapOffer = gapDays > 0 && freezeCount >= gapDays && !alreadyDismissedForThisGap;

    // „Salvează seria mai târziu” (după ce a zis „Nu”): valabil până la
    // freeze_rescue_until și doar dacă acoperirea zilelor chiar îi reface seria.
    let rescue = null;
    try {
      const until = student.freeze_rescue_until;
      const rDates = Array.isArray(student.freeze_rescue_dates) ? student.freeze_rescue_dates.filter(d => d < todayYmd && !daySet.has(d)) : [];
      if (!showGapOffer && until && until >= todayYmd && rDates.length && freezeCount >= rDates.length) {
        const withFz = new Set([...daySet, ...rDates]);
        let c = todayYmd, n = 0;
        if (!withFz.has(c)) c = addDaysYmd(c, -1);
        while (withFz.has(c)) { n++; c = addDaysYmd(c, -1); }
        if (n > curStreak) rescue = { days: rDates.length, dates: rDates, newStreak: n, until };
      }
    } catch (e) { rescue = null; }

    const rpcRes = await fetch(`${SB_URL}/rest/v1/rpc/award_streak_coins`, {
      method: 'POST',
      headers: sbHeaders,
      body: JSON.stringify({
        p_student_id: payload.student_id,
        p_current_streak: curStreak,
        p_base_coins: STREAK_BASE_COINS,
        p_increment: STREAK_INCREMENT,
      }),
    });
    if (!rpcRes.ok) {
      console.error('streak-bonus: award_streak_coins failed', rpcRes.status, await rpcRes.text().catch(() => ''));
      return res.status(502).json({ error: 'Supabase request failed' });
    }
    const rpcRows = await rpcRes.json();
    const result = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
    const awarded = result?.awarded || 0;

    // Important: asteptam (await) toate cererile de notificare de mai jos
    // inainte sa raspundem — pe Vercel, functia se poate "inghesa"/opri chiar
    // dupa ce trimitem raspunsul, iar cererile pornite dar neasteptate
    // ("fire and forget") pot sa nu mai apuce sa ajunga la Supabase. De-aia
    // notificarea catre profesor lipsea uneori.
    if (awarded > 0) {
      await Promise.all([
        // Notificare pentru elev — de ce a primit monedele, nu doar ca le-a primit.
        fetch(`${SB_URL}/rest/v1/notifications`, {
          method: 'POST',
          headers: { ...sbHeaders, Prefer: 'return=minimal' },
          body: JSON.stringify({
            student_id: payload.student_id,
            title: `🪙 Ai primit ${awarded} monede!`,
            message: `Pentru streak-ul tău de ${curStreak} zile la rând!`,
            icon: '🔥',
          }),
        }).catch(() => {}),
        // Si profesorul afla ca elevul a atins un prag de streak.
        fetch(`${SB_URL}/rest/v1/teacher_activity`, {
          method: 'POST',
          headers: { ...sbHeaders, Prefer: 'return=minimal' },
          body: JSON.stringify({
            type: 'streak_milestone',
            student_id: payload.student_id,
            message: `${student.name || 'Un elev'} a atins un streak de ${curStreak} zile!`,
            icon: '🔥',
          }),
        }).catch(() => {}),
      ]);
    }

    // ── Top 5 (dupa monthly_xp) — anuntam profesorul DOAR cand cineva e
    // scos din top 5 de altcineva ("X a fost înlocuit de Y"), NU la simpla
    // schimbare de pozitie in interiorul celor 5 (zgomot) si nici la simpla
    // intrare (asta genera notificari si cand cineva doar isi schimba locul,
    // fara sa iasa nimeni din top 5 — de-aia s-a renuntat la ea). Folosim
    // coloana students.in_top5 ca sa stim cine era in top 5 DATA TRECUTA
    // (nu are nevoie de un tabel separat de "istoric").
    // Fiecare profesor are top 5-ul lui (doar elevii aceluiasi profesor).
    try {
      if (!student.teacher_id) throw new Error('no_teacher');
      const tf = `&teacher_id=eq.${student.teacher_id}`;
      const [rankRes, prevTop5Res] = await Promise.all([
        fetch(`${SB_URL}/rest/v1/students?archived=is.false&access_blocked=is.false${tf}&select=id&order=monthly_xp.desc.nullslast&limit=5`, { headers: sbHeaders }),
        fetch(`${SB_URL}/rest/v1/students?in_top5=is.true${tf}&select=id,name`, { headers: sbHeaders }),
      ]);
      if (rankRes.ok && prevTop5Res.ok) {
        const newTop5Rows = await rankRes.json();
        const prevTop5Rows = await prevTop5Res.json();
        const newIds = Array.isArray(newTop5Rows) ? newTop5Rows.map(r => r.id) : [];
        const prevIds = Array.isArray(prevTop5Rows) ? prevTop5Rows.map(r => r.id) : [];
        const droppedIds = prevIds.filter(id => !newIds.includes(id));
        const enteredIds = newIds.filter(id => !prevIds.includes(id));
        const writes = [];
        // Profesorul afla doar cine a INTRAT in top 5 ("X a intrat în top 5!").
        // (mesajul "X a fost înlocuit de Y" a fost scos.) Nu anuntam nimic cand
        // top 5-ul se populeaza prima data (prevIds gol).
        if (enteredIds.length > 0 && prevIds.length > 0) {
          let enteredNames = {};
          const enteredRes = await fetch(`${SB_URL}/rest/v1/students?id=in.(${enteredIds.join(',')})&select=id,name`, { headers: sbHeaders }).catch(() => null);
          if (enteredRes && enteredRes.ok) {
            const rows = await enteredRes.json();
            rows.forEach(r => { enteredNames[r.id] = r.name; });
          }
          enteredIds.forEach((enteredId) => {
            writes.push(fetch(`${SB_URL}/rest/v1/teacher_activity`, {
              method: 'POST',
              headers: { ...sbHeaders, Prefer: 'return=minimal' },
              body: JSON.stringify({
                type: 'top5_entry',
                student_id: enteredId,
                message: `${enteredNames[enteredId] || 'Un elev'} a intrat în top 5!`,
                icon: '🏆',
              }),
            }).catch(() => {}));
          });
        }
        if (droppedIds.length > 0) {
          writes.push(fetch(`${SB_URL}/rest/v1/students?id=in.(${droppedIds.join(',')})`, {
            method: 'PATCH',
            headers: { ...sbHeaders, Prefer: 'return=minimal' },
            body: JSON.stringify({ in_top5: false }),
          }).catch(() => {}));
        }
        if (enteredIds.length > 0) {
          writes.push(fetch(`${SB_URL}/rest/v1/students?id=in.(${enteredIds.join(',')})`, {
            method: 'PATCH',
            headers: { ...sbHeaders, Prefer: 'return=minimal' },
            body: JSON.stringify({ in_top5: true }),
          }).catch(() => {}));
        }
        if (writes.length) await Promise.all(writes);
      }
    } catch (e) { /* neesential — nu blocam raspunsul principal daca rankingul esueaza */ }

    return res.status(200).json({
      streak: curStreak,
      awarded,
      newCoins: result?.new_coins ?? 0,
      freezeCount,
      gapOffer: showGapOffer ? { gapDays, gapStartDay, potentialStreak: (() => {
        // seria după acoperirea pauzei (inclusiv zilele de dinainte de pauză)
        const s = new Set(daySet); let d = gapStartDay; while (d <= yesterdayYmd) { s.add(d); d = addDaysYmd(d, 1); }
        let c = s.has(todayYmd) ? todayYmd : yesterdayYmd, n = 0; while (s.has(c)) { n++; c = addDaysYmd(c, -1); } return n;
      })() } : null,
      rescue,
    });
  } catch (e) {
    return res.status(500).json({ error: 'Server error' });
  }
}
