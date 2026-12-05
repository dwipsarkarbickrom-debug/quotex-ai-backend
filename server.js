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
app.use(express.json({ limit: '12mb' }));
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
app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'Quotex Online AI', apiConfigured: Boolean(process.env.OPENAI_API_KEY), accessCodeConfigured: Boolean(appAccessCode), model: process.env.OPENAI_MODEL || 'gpt-6.2-sol' }));

app.post('/api/analyze', aiLimiter, requireAppCode, async (req, res) => {
  try {
    if (!process.env.OPENAI_API_KEY) return res.status(503).json({ error: 'Server-এ OpenAI API Key সেট করা হয়নি।' });
    const trades = cleanTrades(req.body?.trades);
    const losses = trades.filter(t => t.result === 'Loss');
    if (!losses.length) return res.json({ notes: [], summary: 'এখনো কোনো লস ট্রেড নেই।' });
    const prompt = `তুমি একজন সতর্ক trading-journal analyst। ব্যবহারকারী Quotex binary-options ট্রেডের শুধু তারিখ, currency pair এবং Win/Loss ফল দিয়েছে। এই তথ্য দিয়ে কোনো নির্দিষ্ট ট্রেড কেন হেরেছে তা নিশ্চিতভাবে জানা যায় না। কখনো কারণ বানিয়ে বলবে না, entry timing, indicators, news, expiry, discipline ইত্যাদি সম্পর্কে প্রমাণ ছাড়া দাবি করবে না। উপলব্ধ তথ্য থেকে pair-wise win/loss pattern, sample size এবং data limitation ব্যাখ্যা করবে। প্রতিটি Loss-এর জন্য বাংলায় সংক্ষিপ্ত ব্যক্তিগত নোট দেবে; তথ্য অপর্যাপ্ত হলে স্পষ্টভাবে বলবে যে কারণ নির্ণয় সম্ভব নয় এবং কী কী অতিরিক্ত তথ্য দরকার। কোনো trade signal, stake advice, profit guarantee বা ভবিষ্যৎ ফলের নিশ্চয়তা দেবে না।\n\nসব ট্রেড: ${JSON.stringify(trades)}\n\nশুধু বৈধ JSON দাও এই আকারে: {"summary":"বাংলায় সামগ্রিক পর্যবেক্ষণ","notes":[{"id":"loss trade id","note":"বাংলায় এই লস ট্রেডের নোট"}]}। প্রতিটি Loss id একবার করে অন্তর্ভুক্ত করো।`;
    const response = await openai.responses.create({ model: process.env.OPENAI_MODEL || 'gpt-6.2-sol', input: prompt });
    let parsed;
    try { parsed = JSON.parse(response.output_text); }
    catch { return res.status(502).json({ error: 'AI-এর উত্তর JSON আকারে পাওয়া যায়নি। আবার চেষ্টা করো।' }); }
    const allowed = new Set(losses.map(t => t.id));
    const notes = Array.isArray(parsed.notes) ? parsed.notes.filter(n => allowed.has(String(n.id))).map(n => ({ id: String(n.id), note: String(n.note || '').slice(0, 1800) })) : [];
    res.json({ summary: String(parsed.summary || '').slice(0, 4000), notes, model: process.env.OPENAI_MODEL || 'gpt-6.2-sol' });
  } catch (err) {
    console.error('analyze_error', err?.status || err?.message || 'unknown');
    res.status(err?.status === 429 ? 429 : 500).json({ error: err?.status === 401 ? 'OpenAI API Key গ্রহণ করা হয়নি। Server-এর Key পরীক্ষা করো।' : 'AI বিশ্লেষণ করা যায়নি। Server log ও API billing/limit পরীক্ষা করো।' });
  }
});


app.post('/api/analyze-screenshot', aiLimiter, requireAppCode, async (req, res) => {
  try {
    if (!process.env.OPENAI_API_KEY) return res.status(503).json({ error: 'Server-এ OpenAI API Key সেট করা হয়নি।' });
    const image = String(req.body?.image || '');
    const pair = String(req.body?.pair || '').trim().slice(0, 40);
    const direction = String(req.body?.direction || 'Unknown').slice(0, 20);
    const entryTime = String(req.body?.entryTime || '').slice(0, 40);
    const expiry = String(req.body?.expiry || '').slice(0, 40);
    const context = String(req.body?.context || '').slice(0, 1000);
    if (!pair) return res.status(400).json({ error: 'Pair লিখতে হবে।' });
    if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(image)) return res.status(400).json({ error: 'সঠিক JPG, PNG বা WEBP screenshot পাঠাও।' });
    if (image.length > 11_200_000) return res.status(413).json({ error: 'ছবিটি বড়। 8 MB-এর ছোট screenshot দাও।' });
    const prompt = `তুমি Quotex binary-options trade review assistant। ব্যবহারকারীর দেওয়া ট্রেডের screenshot ও metadata বাংলায় সতর্কভাবে বিশ্লেষণ করো। Pair: ${pair}. Direction: ${direction}. Entry time: ${entryTime || 'দেওয়া হয়নি'}. Expiry: ${expiry || 'দেওয়া হয়নি'}. অতিরিক্ত তথ্য: ${context || 'দেওয়া হয়নি'}.

উত্তরে এই শিরোনামগুলো রাখো: (১) স্ক্রিনশটে যা স্পষ্ট দেখা যাচ্ছে, (২) সম্ভাব্য Loss-এর কারণ—প্রতিটি কারণকে screenshot evidence-এর সঙ্গে যুক্ত করো, (৩) কোন তথ্য দেখা যাচ্ছে না/নিশ্চিত হওয়া যাচ্ছে না, (৪) পরেরবার কী যাচাই করবে। কেবল ছবিতে দৃশ্যমান তথ্য ও ব্যবহারকারীর metadata ব্যবহার করো। Screenshot যদি শুধু post-trade result বা খুব ছোট/অস্পষ্ট chart হয়, সেটি স্পষ্ট বলো; candle, indicator, support/resistance বা trend কল্পনা করে বলবে না। Expiry moment বা entry marker দেখা না গেলে timing সম্পর্কে নিশ্চিত সিদ্ধান্ত দেবে না। Market news বা live market data যাচাই না করে news-কে কারণ বলবে না। নিশ্চিত কারণ দাবি করবে না; সম্ভাব্য কারণ ও confidence সীমাবদ্ধতা আলাদা করো। কোনো trade signal, ভবিষ্যৎ prediction, profit guarantee বা stake recommendation দেবে না। এটি শিক্ষামূলক post-trade review, আর্থিক পরামর্শ নয়।`;
    const response = await openai.responses.create({
      model: process.env.OPENAI_MODEL || 'gpt-6.2-sol',
      input: [{ role: 'user', content: [
        { type: 'input_text', text: prompt },
        { type: 'input_image', image_url: image, detail: 'high' }
      ] }]
    });
    res.json({ analysis: String(response.output_text || 'বিশ্লেষণ পাওয়া যায়নি।').slice(0, 9000), model: process.env.OPENAI_MODEL || 'gpt-6.2-sol' });
  } catch (err) {
    console.error('screenshot_analysis_error', err?.status || err?.message || 'unknown');
    res.status(err?.status === 429 ? 429 : 500).json({ error: err?.status === 401 ? 'OpenAI API Key গ্রহণ করা হয়নি। Server-এর Key পরীক্ষা করো।' : 'Screenshot বিশ্লেষণ করা যায়নি। API billing/limit ও Render logs পরীক্ষা করো।' });
  }
});

app.post('/api/ask', aiLimiter, requireAppCode, async (req, res) => {
  try {
    if (!process.env.OPENAI_API_KEY) return res.status(503).json({ error: 'Server-এ OpenAI API Key সেট করা হয়নি।' });
    const question = String(req.body?.question || '').trim().slice(0, 1200);
    if (!question) return res.status(400).json({ error: 'প্রশ্ন লিখো।' });
    const trades = cleanTrades(req.body?.trades || []);
    const prompt = `তুমি একটি সতর্ক Quotex trading journal সহকারী। বাংলায় উত্তর দাও। ব্যবহারকারীর রেকর্ড: ${JSON.stringify(trades)}। প্রশ্ন: ${question}\nশুধু রেকর্ডে থাকা তথ্যের ভিত্তিতে বিশ্লেষণ করো। তথ্য না থাকলে তা বলো; ট্রেড সিগন্যাল, নিশ্চিত লাভ বা ব্যক্তিগত আর্থিক পরামর্শ দিও না।`;
    const response = await openai.responses.create({ model: process.env.OPENAI_MODEL || 'gpt-6.2-sol', input: prompt });
    res.json({ answer: response.output_text || 'উত্তর পাওয়া যায়নি।' });
  } catch (err) {
    console.error('ask_error', err?.status || err?.message || 'unknown');
    res.status(500).json({ error: 'AI উত্তর দিতে পারেনি। API Key, billing ও server log পরীক্ষা করো।' });
  }
});

app.get('/', (_req, res) => res.type('text').send('Quotex Online AI backend is running.')); 
app.listen(port, () => console.log(`Quotex AI backend listening on ${port}`));
