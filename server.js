import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import OpenAI from 'openai';

const app = express();
const port = Number(process.env.PORT || 3000);
const appAccessCode = process.env.APP_ACCESS_CODE || '';
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: process.env.ALLOWED_ORIGIN ? process.env.ALLOWED_ORIGIN.split(',').map(s => s.trim()) : '*', methods: ['GET','POST'], allowedHeaders: ['Content-Type','Authorization'] }));
app.use(express.json({ limit: '100kb' }));
const aiLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'অনেক বেশি অনুরোধ হয়েছে। ১৫ মিনিট পরে আবার চেষ্টা করো।' } });

function requireAppCode(req, res, next) {
  if (!appAccessCode) return res.status(503).json({ error: 'Backend-এ APP_ACCESS_CODE সেট করা হয়নি।' });
  const supplied = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (supplied.length !== appAccessCode.length || supplied !== appAccessCode) return res.status(401).json({ error: 'App access code সঠিক নয়।' });
  next();
}
function cleanTrades(input) {
  if (!Array.isArray(input) || input.length > 500) throw new Error('সর্বোচ্চ ৫০০টি ট্রেড পাঠানো যাবে।');
  return input.map((t, i) => ({
    id: String(t.id ?? i).slice(0, 80),
    date: String(t.date ?? '').slice(0, 20),
    pair: String(t.asset ?? t.pair ?? '').slice(0, 30),
    result: t.outcome === 'win' ? 'Win' : t.outcome === 'loss' ? 'Loss' : 'Other'
  })).filter(t => t.result === 'Win' || t.result === 'Loss');
}
app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'Quotex Online AI', apiConfigured: Boolean(process.env.OPENAI_API_KEY), accessCodeConfigured: Boolean(appAccessCode), model: process.env.OPENAI_MODEL || 'gpt-5.5' }));

app.post('/api/analyze', aiLimiter, requireAppCode, async (req, res) => {
  try {
    if (!process.env.OPENAI_API_KEY) return res.status(503).json({ error: 'Server-এ OpenAI API Key সেট করা হয়নি।' });
    const trades = cleanTrades(req.body?.trades);
    const losses = trades.filter(t => t.result === 'Loss');
    if (!losses.length) return res.json({ notes: [], summary: 'এখনো কোনো লস ট্রেড নেই।' });
    const prompt = `তুমি একজন সতর্ক trading-journal analyst। ব্যবহারকারী Quotex binary-options ট্রেডের শুধু তারিখ, currency pair এবং Win/Loss ফল দিয়েছে। এই তথ্য দিয়ে কোনো নির্দিষ্ট ট্রেড কেন হেরেছে তা নিশ্চিতভাবে জানা যায় না। কখনো কারণ বানিয়ে বলবে না, entry timing, indicators, news, expiry, discipline ইত্যাদি সম্পর্কে প্রমাণ ছাড়া দাবি করবে না। উপলব্ধ তথ্য থেকে pair-wise win/loss pattern, sample size এবং data limitation ব্যাখ্যা করবে। প্রতিটি Loss-এর জন্য বাংলায় সংক্ষিপ্ত ব্যক্তিগত নোট দেবে; তথ্য অপর্যাপ্ত হলে স্পষ্টভাবে বলবে যে কারণ নির্ণয় সম্ভব নয় এবং কী কী অতিরিক্ত তথ্য দরকার। কোনো trade signal, stake advice, profit guarantee বা ভবিষ্যৎ ফলের নিশ্চয়তা দেবে না।\n\nসব ট্রেড: ${JSON.stringify(trades)}\n\nশুধু বৈধ JSON দাও এই আকারে: {"summary":"বাংলায় সামগ্রিক পর্যবেক্ষণ","notes":[{"id":"loss trade id","note":"বাংলায় এই লস ট্রেডের নোট"}]}। প্রতিটি Loss id একবার করে অন্তর্ভুক্ত করো।`;
    const response = await openai.responses.create({ model: process.env.OPENAI_MODEL || 'gpt-5.5', input: prompt });
    let parsed;
    try { parsed = JSON.parse(response.output_text); }
    catch { return res.status(502).json({ error: 'AI-এর উত্তর JSON আকারে পাওয়া যায়নি। আবার চেষ্টা করো।' }); }
    const allowed = new Set(losses.map(t => t.id));
    const notes = Array.isArray(parsed.notes) ? parsed.notes.filter(n => allowed.has(String(n.id))).map(n => ({ id: String(n.id), note: String(n.note || '').slice(0, 1800) })) : [];
    res.json({ summary: String(parsed.summary || '').slice(0, 4000), notes, model: process.env.OPENAI_MODEL || 'gpt-5.5' });
  } catch (err) {
    console.error('analyze_error', err?.status || err?.message || 'unknown');
    res.status(err?.status === 429 ? 429 : 500).json({ error: err?.status === 401 ? 'OpenAI API Key গ্রহণ করা হয়নি। Server-এর Key পরীক্ষা করো।' : 'AI বিশ্লেষণ করা যায়নি। Server log ও API billing/limit পরীক্ষা করো।' });
  }
});

app.post('/api/ask', aiLimiter, requireAppCode, async (req, res) => {
  try {
    if (!process.env.OPENAI_API_KEY) return res.status(503).json({ error: 'Server-এ OpenAI API Key সেট করা হয়নি।' });
    const question = String(req.body?.question || '').trim().slice(0, 1200);
    if (!question) return res.status(400).json({ error: 'প্রশ্ন লিখো।' });
    const trades = cleanTrades(req.body?.trades || []);
    const prompt = `তুমি একটি সতর্ক Quotex trading journal সহকারী। বাংলায় উত্তর দাও। ব্যবহারকারীর রেকর্ড: ${JSON.stringify(trades)}। প্রশ্ন: ${question}\nশুধু রেকর্ডে থাকা তথ্যের ভিত্তিতে বিশ্লেষণ করো। তথ্য না থাকলে তা বলো; ট্রেড সিগন্যাল, নিশ্চিত লাভ বা ব্যক্তিগত আর্থিক পরামর্শ দিও না।`;
    const response = await openai.responses.create({ model: process.env.OPENAI_MODEL || 'gpt-5.5', input: prompt });
    res.json({ answer: response.output_text || 'উত্তর পাওয়া যায়নি।' });
  } catch (err) {
    console.error('ask_error', err?.status || err?.message || 'unknown');
    res.status(500).json({ error: 'AI উত্তর দিতে পারেনি। API Key, billing ও server log পরীক্ষা করো।' });
  }
});

app.get('/', (_req, res) => res.type('text').send('Quotex Online AI backend is running.')); 
app.listen(port, () => console.log(`Quotex AI backend listening on ${port}`));
