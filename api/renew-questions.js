import admin from 'firebase-admin';

const MAX_QUESTIONS = 4000; // Tope total de preguntas en Firestore
const PER_CATEGORY = 10;    // Candidatas por categoría en cada corrida
const MODEL = 'gemini-3.5-flash-lite';

const CATEGORIES = [
  { id: 'mundiales', name: 'Mundiales y Selecciones' },
  { id: 'historia', name: 'Historia y Leyendas' },
  { id: 'clubes', name: 'Clubes y Estadios' },
  { id: 'reglas', name: 'Reglas y Táctica' },
  { id: 'argentino', name: 'Fútbol Argentino y Sudam.' },
  { id: 'curiosidades', name: 'Récords y Curiosidades' }
];

function getDb() {
  if (!admin.apps.length) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });
  }
  return admin.firestore();
}

async function callGemini(apiKey, prompt) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json' }
      })
    }
  );
  if (!res.ok) return null;
  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  try {
    return JSON.parse(rawText);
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

    // Lee preguntas existentes con su fecha para evitar duplicados y poder reciclar las más viejas
    const existingSnap = await db.collection('questions').select('q', 'createdAt').get();
    const existingSet = new Set();
    const existingDocs = [];

    existingSnap.forEach((doc) => {
      const data = doc.data();
      if (typeof data?.q === 'string') {
        existingSet.add(data.q.trim().toLowerCase());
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
      // Paso 1: Generar candidatas
      const genPrompt = `Generá exactamente ${PER_CATEGORY} preguntas de trivia de fútbol en español rioplatense para la categoría "${cat.name}".
Devolvé SOLO un JSON array válido (sin markdown ni texto extra) donde cada objeto tenga:
- "q": pregunta clara y verificable
- "options": array de exactamente 4 opciones distintas
- "answer": string que coincida exactamente con una de las 4 opciones
- "exp": explicación breve (1 oración)
- "level": 1 (clásica) o 2 (difícil)
Evitá preguntas ambiguas, polémicas, muy recientes sin certeza o que admitan más de una respuesta correcta.`;

      const items = await callGemini(apiKey, genPrompt);
      if (!Array.isArray(items)) continue;

      // Filtrado estructural y de duplicados antes del doble chequeo
      const candidates = items.filter((item) => {
        if (
          !item ||
          typeof item.q !== 'string' ||
          !Array.isArray(item.options) ||
          item.options.length !== 4 ||
          !item.options.includes(item.answer)
        ) {
          return false;
        }
        const uniqueOpts = new Set(item.options.map((o) => String(o).trim().toLowerCase()));
        if (uniqueOpts.size !== 4) return false;

        const norm = item.q.trim().toLowerCase();
        return !existingSet.has(norm);
      });

      if (candidates.length === 0) continue;
      generated += candidates.length;

      // Paso 2: Doble chequeo estricto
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
Ante la menor duda, descartala.

Devolvé SOLO un objeto JSON con este formato exacto:
{ "approved": [0, 2] }
donde "approved" contiene únicamente los números "index" aprobados.

Preguntas a revisar:
${JSON.stringify(reviewPayload)}`;

      const reviewResult = await callGemini(apiKey, verifyPrompt);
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
        saved.push(docData.id);
      }
    }

    // Reciclado: si el total supera MAX_QUESTIONS, borra las más viejas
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