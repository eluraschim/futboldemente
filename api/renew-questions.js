import admin from 'firebase-admin';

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

export default async function handler(req, res) {
  // Verifica el token secreto que envía Vercel Cron automáticamente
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

    // Lee preguntas existentes para evitar duplicados
    const existingSnap = await db.collection('questions').select('q').get();
    const existingSet = new Set();
    existingSnap.forEach((doc) => {
      const q = doc.data()?.q;
      if (typeof q === 'string') existingSet.add(q.trim().toLowerCase());
    });

    // Genera 2 preguntas por categoría por día (12 nuevas/día)
    const perCategory = 2;
    const saved = [];

    for (const cat of CATEGORIES) {
      const prompt = `Generá exactamente ${perCategory} preguntas de trivia de fútbol en español rioplatense para la categoría "${cat.name}".
Devolvé SOLO un JSON array válido (sin markdown ni texto extra) donde cada objeto tenga:
- "q": pregunta clara y verificable
- "options": array de exactamente 4 opciones distintas
- "answer": string que coincida exactamente con una de las 4 opciones
- "exp": explicación breve (1 oración)
- "level": 1 (clásica) o 2 (difícil)
Evitá preguntas ambiguas o que no estén confirmadas.`;

      const geminiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: 'application/json' }
          })
        }
      );

      if (!geminiRes.ok) continue;
      const data = await geminiRes.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '[]';

      let items = [];
      try {
        items = JSON.parse(rawText);
      } catch {
        continue;
      }

      if (!Array.isArray(items)) continue;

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

    return res.status(200).json({ ok: true, added: saved.length });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}