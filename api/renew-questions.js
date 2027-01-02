import admin from 'firebase-admin';

const MAX_QUESTIONS = 400; // Tope total de preguntas en Firestore
const PER_CATEGORY = 10;   // Candidatas por categoría en cada corrida
const MODEL = 'gemini-3.5-flash-lite';

const CATEGORIES = [
  { id: 'mundiales', name: 'Mundiales y Selecciones' },
  { id: 'historia', name: 'Historia y Leyendas' },
  { id: 'clubes', name: 'Clubes y Estadios' },
  { id: 'reglas', name: 'Reglas y Táctica' },
  { id: 'argentino', name: 'Fútbol Argentino y Sudam.' },
  { id: 'curiosidades', name: 'Récords y Curiosidades' }
];


function normalizeLeakText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

const LEAK_STOPWORDS = new Set([
  'estadio', 'mundial', 'mundiales', 'copa', 'club', 'clubes', 'seleccion',
  'partido', 'partidos', 'final', 'finales', 'torneo', 'liga', 'goles', 'gol',
  'arquero', 'jugador', 'equipo', 'ciudad', 'pais', 'barrio', 'nombre',
  'mayor', 'mejor', 'primero', 'primer', 'primera', 'unico', 'unica', 'mas',
  'menos', 'entre', 'sobre', 'desde', 'hasta', 'contra', 'para', 'todos',
  'todas', 'solo', 'porque', 'donde', 'cuando', 'cual', 'quien', 'como',
  'tarjeta', 'metros', 'ventanas', 'presion', 'cancha', 'campo', 'tiempo',
  'minutos', 'segundos', 'anos', 'edicion', 'champions', 'libertadores',
  'america', 'europa', 'internacional', 'nacional', 'profesional', 'deportivo',
  'atletico', 'racing', 'boca', 'river', 'real', 'inter', 'milan', 'sport',
  'united', 'city', 'arena', 'park', 'stadium'
]);

function answerLeaksInQuestion(qText, answerText) {
  const nq = normalizeLeakText(qText);
  const na = normalizeLeakText(answerText);
  if (!nq || !na || na.length < 3) return false;
  const escFull = na.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`(^|[^a-z0-9])${escFull}([^a-z0-9]|$)`, 'i').test(nq)) return true;
  const scoreMatch = na.match(/\b(\d{1,2})\s*[-–a]\s*(\d{1,2})\b/);
  if (scoreMatch) {
    const sRe = new RegExp(`\\b${scoreMatch[1]}\\s*[-–a]\\s*${scoreMatch[2]}\\b`, 'i');
    if (sRe.test(nq)) return true;
  }
  const tokens = na.split(/[^a-z0-9]+/).filter(t => t.length >= 5 && !LEAK_STOPWORDS.has(t));
  for (const tok of tokens) {
    if (tok.length >= 6 && new RegExp(`(^|[^a-z0-9])${tok}([^a-z0-9]|$)`, 'i').test(nq)) {
      return true;
    }
  }
  return false;
}


const SIM_STOPWORDS = new Set([
  'que', 'cual', 'cuales', 'quien', 'quienes', 'donde', 'cuando', 'como', 'cuanto',
  'cuantos', 'cuantas', 'por', 'para', 'con', 'sin', 'del', 'las', 'los', 'una',
  'uno', 'unos', 'unas', 'este', 'esta', 'estos', 'estas', 'ese', 'esa', 'fue',
  'son', 'era', 'mas', 'menos', 'muy', 'sobre', 'entre', 'desde', 'hasta', 'contra',
  'todo', 'toda', 'todos', 'todas', 'otro', 'otra', 'mismo', 'misma', 'hizo', 'gano',
  'jugo', 'disputo', 'marco', 'anoto', 'convirtio', 'llama', 'llamo', 'conoce',
  'equipo', 'club', 'seleccion', 'pais', 'ciudad', 'estadio', 'partido', 'final',
  'copa', 'mundial', 'futbol', 'torneo', 'historia', 'primer', 'primero', 'primera',
  'unico', 'unica', 'mayor', 'mejor', 'ano', 'anos', 'goles', 'gol'
]);

function getQuestionTokens(qText) {
  return new Set(
    normalizeLeakText(qText)
      .split(/[^a-z0-9]+/)
      .filter(t => t.length >= 3 && !SIM_STOPWORDS.has(t))
  );
}

function isTooSimilarQuestion(qText, existingList) {
  if (!Array.isArray(existingList) || existingList.length === 0) return false;
  const aTokens = getQuestionTokens(qText);
  if (aTokens.size < 2) return false;
  for (const prev of existingList) {
    const bTokens = getQuestionTokens(prev);
    if (bTokens.size < 2) continue;
    let overlap = 0;
    for (const t of aTokens) {
      if (bTokens.has(t)) overlap += 1;
    }
    if (overlap === 0) continue;
    const union = aTokens.size + bTokens.size - overlap;
    const minSize = Math.min(aTokens.size, bTokens.size);
    if (overlap / union >= 0.58) return true;
    if (minSize >= 3 && overlap / minSize >= 0.8) return true;
  }
  return false;
}


function hasOutdatedRecordClaim(qText, answerText) {
  const nq = normalizeLeakText(qText);
  const na = normalizeLeakText(answerText);
  if (!nq || !na) return false;
  const isWc = /mundial|copa del mundo/.test(nq);
  // Lothar Matthäus ya NO tiene el récord de presencias/partidos en Mundiales (lo superó Messi en Qatar 2022)
  if (isWc && /partid|presenci|encuentr/.test(nq) && /mas|mayor|record|historic/.test(nq) && /matth|matheaus|mateus/.test(na)) {
    return true;
  }
  // Miroslav Klose ya NO es el máximo goleador histórico tras el Mundial 2026 (Mbappé)
  if (isWc && /goleador/.test(nq) && /maxim|record|historic/.test(nq) && /klose/.test(na) && !/2022|2018|2014/.test(nq)) {
    return true;
  }
  return false;
}

function getDb() {
  if (!admin.apps.length) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });
  }
  return admin.firestore();
}

async function callGemini(apiKey, prompt, temperature = 0.9) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature,
          responseMimeType: 'application/json'
        }
      })
    }
  );
  if (!res.ok) return null;
  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  try {
    return JSON.parse(rawText.replace(/```json|```/g, '').trim());
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  const authHeader = req.headers.authorization;
  if (!process.env.CRON_SECRET || authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'No autorizado' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !process.env.FIREBASE_SERVICE_ACCOUNT) {
    return res.status(500).json({ error: 'Faltan variables de entorno' });
  }

  try {
    const db = getDb();

    // Lee preguntas existentes (categoría, texto y fecha) para evitar duplicados antes y después de generar
    const existingSnap = await db.collection('questions').select('cat', 'q', 'createdAt').get();
    const existingSet = new Set();
    const existingByCat = new Map();
    const existingDocs = [];

    existingSnap.forEach((doc) => {
      const data = doc.data();
      const qText = typeof data?.q === 'string' ? data.q.trim() : '';
      const catId = typeof data?.cat === 'string' ? data.cat : '';

      if (qText) {
        existingSet.add(qText.toLowerCase());
        if (catId) {
          if (!existingByCat.has(catId)) existingByCat.set(catId, []);
          existingByCat.get(catId).push(qText);
        }
      }

      existingDocs.push({
        id: doc.id,
        createdAt: Number(data?.createdAt || 0)
      });
    });

    const saved = [];
    let generated = 0;
    let rejected = 0;

    for (const cat of CATEGORIES) {
      // Lista completa de preguntas existentes de esta misma categoría para que Gemini las evite antes de generar
      const catList = existingByCat.get(cat.id) || [];
      const avoidSample = catList.join(' | ');
      const avoidBlock = avoidSample
        ? `\nNO repitas ni parafrasees estas preguntas ya existentes en la categoría: ${avoidSample}`
        : '';

      // Paso 1: Generar candidatas (temperature: 0.9)
      const genPrompt = `Generá exactamente ${PER_CATEGORY} preguntas de trivia de fútbol en español rioplatense para la categoría "${cat.name}".
Devolvé SOLO un JSON array válido (sin markdown ni texto extra) donde cada objeto tenga:
- "q": pregunta clara y verificable
- "options": array de exactamente 4 opciones distintas
- "answer": string que coincida exactamente con una de las 4 opciones
- "exp": explicación breve (1 oración)
- "level": 1 (clásica) o 2 (difícil)
Evitá preguntas ambiguas, polémicas, muy recientes sin certeza o que admitan más de una respuesta correcta.
NUNCA incluyas la respuesta correcta (ni el nombre del estadio, club, jugador o marcador) dentro del texto de la pregunta "q".
Sé conciso: "q" debe tener máximo 100 caracteres (1-2 líneas) y cada opción máximo 35 caracteres (1-4 palabras).
Datos actualizados obligatorios: Lionel Messi (NO Lothar Matthäus) tiene el récord de presencias/partidos en Mundiales. Kylian Mbappé (NO Miroslav Klose) es el máximo goleador histórico de los Mundiales masculinos tras 2026.${avoidBlock}`;

      const items = await callGemini(apiKey, genPrompt, 0.9);
      if (!Array.isArray(items)) continue;

      // Filtrado estructural y de duplicados antes del doble chequeo
      const candidates = [];
      const seenBatch = new Set();

      for (const item of items) {
        if (
          !item ||
          typeof item.q !== 'string' ||
          !Array.isArray(item.options) ||
          item.options.length !== 4 ||
          !item.options.includes(item.answer)
        ) {
          continue;
        }
        const uniqueOpts = new Set(item.options.map((o) => String(o).trim().toLowerCase()));
        if (uniqueOpts.size !== 4) continue;
        if (item.q.trim().length > 105) continue;
        if (item.options.some((o) => String(o).trim().length > 38)) continue;
        if (answerLeaksInQuestion(item.q, item.answer)) continue;
        if (hasOutdatedRecordClaim(item.q, item.answer)) continue;

        const norm = item.q.trim().toLowerCase();
        if (existingSet.has(norm) || seenBatch.has(norm)) continue;
        const batchQs = candidates.map((c) => c.q);
        if (isTooSimilarQuestion(item.q, catList) || isTooSimilarQuestion(item.q, batchQs)) continue;

        seenBatch.add(norm);
        candidates.push(item);
      }

      if (candidates.length === 0) continue;
      generated += candidates.length;

      // Paso 2: Doble chequeo estricto (temperature: 0.1)
      const reviewPayload = candidates.map((c, idx) => ({
        index: idx,
        q: c.q.trim(),
        options: c.options.map(String),
        answer: String(c.answer),
        exp: typeof c.exp === 'string' ? c.exp.trim() : ''
      }));

      const verifyPrompt = `Sos un verificador estricto de datos de fútbol. Revisá cada pregunta del siguiente JSON.
Aprobá una pregunta ÚNICAMENTE si estás 100% seguro de que:
1. El dato histórico, reglamentario o estadístico es verdadero y no está desactualizado.
2. La opción marcada en "answer" es la única respuesta correcta entre las 4 opciones.
3. No hay ambigüedad, errores de redacción ni fechas/marcadores dudosos.
4. La explicación "exp" es coherente y correcta.
5. El texto de la pregunta "q" NO regala ni contiene la respuesta correcta (ni el nombre del estadio, equipo o marcador correcto).
6. NO usa récords desactualizados: Messi superó a Matthäus en presencias en Mundiales y Mbappé superó a Klose como máximo goleador histórico tras 2026.
Ante la menor duda, descartala.

Devolvé SOLO un objeto JSON con este formato exacto:
{ "approved": [0, 2] }
donde "approved" contiene únicamente los números "index" aprobados.

Preguntas a revisar:
${JSON.stringify(reviewPayload)}`;

      const reviewResult = await callGemini(apiKey, verifyPrompt, 0.1);
      const approvedIndices = new Set(
        Array.isArray(reviewResult?.approved)
          ? reviewResult.approved.map((n) => Number(n)).filter((n) => Number.isInteger(n))
          : []
      );

      for (let i = 0; i < candidates.length; i++) {
        if (!approvedIndices.has(i)) {
          rejected++;
          continue;
        }

        const item = candidates[i];
        const norm = item.q.trim().toLowerCase();
        if (existingSet.has(norm)) continue;

        const docData = {
          id: `cron_${cat.id}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          cat: cat.id,
          q: item.q.trim(),
          options: item.options.map(String),
          answer: String(item.answer),
          exp: typeof item.exp === 'string' ? item.exp.trim() : '',
          level: Number(item.level) === 2 ? 2 : 1,
          isAi: true,
          createdAt: Date.now()
        };

        await db.collection('questions').add(docData);
        existingSet.add(norm);
        if (!existingByCat.has(cat.id)) existingByCat.set(cat.id, []);
        existingByCat.get(cat.id).push(item.q.trim());
        saved.push(docData.id);
      }
    }

    // Reciclado: si el total supera MAX_QUESTIONS (400), borra las más viejas
    let deleted = 0;
    const totalAfter = existingDocs.length + saved.length;
    const toDeleteCount = Math.min(totalAfter - MAX_QUESTIONS, existingDocs.length);

    if (toDeleteCount > 0) {
      existingDocs.sort((a, b) => a.createdAt - b.createdAt);
      const oldest = existingDocs.slice(0, toDeleteCount);
      for (let i = 0; i < oldest.length; i += 400) {
        const batch = db.batch();
        oldest.slice(i, i + 400).forEach((d) => {
          batch.delete(db.collection('questions').doc(d.id));
        });
        await batch.commit();
      }
      deleted = oldest.length;
    }

    return res.status(200).json({
      ok: true,
      generated,
      rejected,
      added: saved.length,
      deleted,
      total: totalAfter - deleted
    });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}