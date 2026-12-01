import express from "express";
import crypto from "crypto";
import Anthropic from "@anthropic-ai/sdk";
import { createClient } from "@supabase/supabase-js";
import nodemailer from "nodemailer";

const E = process.env;
const MODEL = E.MODEL || "claude-sonnet-5-5";
const ai = new Anthropic({ apiKey: E.ANTHROPIC_API_KEY });
const db = createClient(E.SUPABASE_URL, E.SUPABASE_KEY);
const mail = E.SMTP_USER ? nodemailer.createTransport({ service: "gmail", auth: { user: E.SMTP_USER, pass: E.SMTP_PASS } }) : null;
const app = express();
app.use(express.json({ verify: (req, _r, buf) => { req.raw = buf; } }));

/* ---------- teams: each agent only touches its own tables ---------- */
const TEAMS = {
  sales:   { tables: ["leads", "emails"],    job: "Sales agent. Track leads, quotes and deals. Pricing guide (ZAR): basic site 2,500-3,500; professional 4,500-7,500; online store 8,000-12,000. Use find_leads to search Google for local businesses (prefer ones with NO website or a weak one). To email a lead use draft_email: friendly, specific, under 90 words, no false claims. You can only DRAFT emails; the founder approves each one before it is sent. Never draft for a lead marked do_not_contact." },
  build:   { tables: ["projects"],           job: "Build agent. Track client projects, status and deadlines. Flag anything late." },
  care:    { tables: ["invoices", "projects"], job: "Client Care agent. Track invoices, payments and overdue accounts. You only record and report; you never message clients." },
  content: { tables: ["content"],            job: "Content agent. Write captions, posts and video ideas, and save them as drafts." },
  growth:  { tables: ["content", "leads"],   job: "Growth agent. Suggest ways to win more clients from the data and drafts you can see." }
};
const today = () => new Date().toLocaleDateString("en-ZA", { timeZone: "Africa/Johannesburg", dateStyle: "full" });

const dbTools = [
  { name: "db_list", description: "List rows from a table, newest first. Optional status filter.",
    input_schema: { type: "object", properties: { table: { type: "string" }, status: { type: "string" } }, required: ["table"] } },
  { name: "db_add", description: "Add a row to a table.",
    input_schema: { type: "object", properties: { table: { type: "string" }, row: { type: "object" } }, required: ["table", "row"] } },
  { name: "db_update", description: "Update a row by id.",
    input_schema: { type: "object", properties: { table: { type: "string" }, id: { type: "number" }, patch: { type: "object" } }, required: ["table", "id", "patch"] } }
];

function teamExec(team) {
  const ok = TEAMS[team].tables;
  return async (name, a) => {
    if (name === "find_leads") return findLeads(a);
    if (name === "draft_email") return draftEmail(a);
    if (!ok.includes(a.table)) return { error: `The ${team} team cannot use ${a.table}` };
    if (name === "db_list") {
      let q = db.from(a.table).select("*").order("created_at", { ascending: false }).limit(100);
      if (a.status) q = q.eq("status", a.status);
      const { data, error } = await q; return error ? { error: error.message } : data;
    }
    if (name === "db_add") { const { data, error } = await db.from(a.table).insert(a.row).select(); return error ? { error: error.message } : data; }
    if (name === "db_update") { const { data, error } = await db.from(a.table).update(a.patch).eq("id", a.id).select(); return error ? { error: error.message } : data; }
  };
}

/* ---------- generic tool loop ---------- */
async function run({ system, messages, tools, exec }) {
  const msgs = [...messages];
  for (let i = 0; i < 6; i++) {
    const r = await ai.messages.create({ model: MODEL, max_tokens: 1024, system, tools, messages: msgs });
    msgs.push({ role: "assistant", content: r.content });
    if (r.stop_reason !== "tool_use") return r.content.filter(b => b.type === "text").map(b => b.text).join("\n");
    const results = [];
    for (const b of r.content.filter(b => b.type === "tool_use")) {
      let out; try { out = await exec(b.name, b.input); } catch (e) { out = { error: e.message }; }
      results.push({ type: "tool_result", tool_use_id: b.id, content: JSON.stringify(out ?? null) });
    }
    msgs.push({ role: "user", content: results });
  }
  return "I ran out of steps on that. Try a narrower question.";
}

const askTeam = (team, question) => run({
  system: `You are the ${team} team at Elham Studios, a South African web and software studio. ${TEAMS[team].job} Today is ${today()}. Use your tools for facts; never invent numbers. If the data is empty, say so. Answer briefly in rand (R).`,
  messages: [{ role: "user", content: question }],
  tools: team === "sales" ? [...dbTools, ...salesTools] : dbTools, exec: teamExec(team)
});

/* ---------- online lead finding, email, phone ---------- */
const salesTools = [
  { name: "find_leads", description: "Search Google Maps for local businesses (e.g. 'plumbers in Polokwane') and save new ones as leads with phone, website and email when found.",
    input_schema: { type: "object", properties: { query: { type: "string" }, max: { type: "number" } }, required: ["query"] } },
  { name: "draft_email", description: "Draft an email to a lead that has an email address. It is NOT sent until the founder approves it.",
    input_schema: { type: "object", properties: { lead_id: { type: "number" }, subject: { type: "string" }, body: { type: "string" } }, required: ["lead_id", "subject", "body"] } }
];

async function findEmail(url) {
  try {
    const t = await (await fetch(url, { signal: AbortSignal.timeout(6000) })).text();
    const m = t.match(/[\w.+-]+@[\w-]+\.[\w.-]+/g) || [];
    return m.find(e => !/\.(png|jpe?g|gif|svg|webp)$/i.test(e) && !/sentry|example|wixpress/i.test(e)) || null;
  } catch { return null; }
}

async function findLeads({ query, max = 15 }) {
  if (!E.GOOGLE_KEY) return { error: "GOOGLE_KEY is not set yet" };
  const r = await fetch("https://places.googleapis.com/v1/places:searchText", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Goog-Api-Key": E.GOOGLE_KEY,
      "X-Goog-FieldMask": "places.displayName,places.formattedAddress,places.websiteUri,places.nationalPhoneNumber,places.googleMapsUri,places.rating,places.userRatingCount" },
    body: JSON.stringify({ textQuery: query, maxResultCount: Math.min(max, 20), regionCode: "ZA" })
  });
  const j = await r.json();
  if (!r.ok) return { error: j.error?.message || r.status };
  const out = [];
  for (const p of j.places || []) {
    const name = p.displayName?.text; if (!name) continue;
    const { data: ex } = await db.from("leads").select("id").eq("name", name).limit(1);
    if (ex?.length) continue;
    const email = p.websiteUri ? await findEmail(p.websiteUri) : null;
    const { data } = await db.from("leads").insert({
      name, source: "google", status: "new", phone: p.nationalPhoneNumber || null, email, website: p.websiteUri || null,
      notes: `${p.formattedAddress || ""} | ${p.websiteUri ? "has website" : "NO website"} | rating ${p.rating || "-"} (${p.userRatingCount || 0}) | ${p.googleMapsUri || ""}`
    }).select("id,name,phone,email,website");
    out.push(data?.[0]);
  }
  return { added: out.length, leads: out };
}

async function draftEmail({ lead_id, subject, body }) {
  const { data: l } = await db.from("leads").select("name,email,status").eq("id", lead_id).single();
  if (!l?.email) return { error: "That lead has no email address" };
  if (l.status === "do_not_contact") return { error: "That lead opted out" };
  const { data, error } = await db.from("emails").insert({ lead_id, to_email: l.email, subject, body }).select("id,to_email,subject");
  return error ? { error: error.message } : { drafted: data[0], note: "Waiting for the founder to reply approve or reject" };
}

const FOOT = "\n\n--\nElham Studios\nIf you would rather not hear from us, reply STOP and we will not contact you again.";
async function decideEmail(id, ok) {
  const { data: m } = await db.from("emails").select("*").eq("id", id).eq("status", "pending").maybeSingle();
  if (!m) return "There is no pending email with that number.";
  if (!ok) { await db.from("emails").update({ status: "rejected" }).eq("id", id); return `Email ${id} rejected.`; }
  if (!mail) return "Email is not set up yet (SMTP_USER and SMTP_PASS are missing).";
  const since = new Date(Date.now() - 864e5).toISOString();
  const { count } = await db.from("emails").select("id", { count: "exact", head: true }).eq("status", "sent").gte("sent_at", since);
  if (count >= (+E.MAX_EMAILS_PER_DAY || 20)) return "Daily email limit reached. Try again tomorrow.";
  await mail.sendMail({ from: `"Elham Studios" <${E.SMTP_USER}>`, to: m.to_email, subject: m.subject, text: m.body + FOOT });
  await db.from("emails").update({ status: "sent", sent_at: new Date().toISOString() }).eq("id", id);
  return `Email ${id} sent to ${m.to_email}.`;
}

async function callOwner(message) {
  if (!E.TWILIO_SID) return { error: "Phone calling is not set up yet" };
  const say = message.replace(/[<>&]/g, " ");
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${E.TWILIO_SID}/Calls.json`, {
    method: "POST",
    headers: { Authorization: "Basic " + Buffer.from(`${E.TWILIO_SID}:${E.TWILIO_TOKEN}`).toString("base64") },
    body: new URLSearchParams({ To: "+" + E.OWNER_NUMBER, From: E.TWILIO_FROM,
      Twiml: `<Response><Say voice="alice">Message from Shai. ${say}</Say><Pause length="1"/><Say voice="alice">Again. ${say}</Say></Response>` })
  });
  return r.ok ? { called: true } : { error: (await r.text()).slice(0, 200) };
}

/* ---------- Shai: chief of staff ---------- */
const shaiTools = [
  { name: "overview", description: "Live business snapshot across every table: lead counts and value, projects by status, unpaid and overdue invoices, content drafts.",
    input_schema: { type: "object", properties: {} } },
  { name: "ask_team", description: "Ask one team to answer or to record something. Teams: sales, build, care, content, growth.",
    input_schema: { type: "object", properties: { team: { type: "string", enum: Object.keys(TEAMS) }, question: { type: "string" } }, required: ["team", "question"] } },
  { name: "call_owner", description: "Phone the founder and read a short message aloud. Use ONLY for something urgent (a client emergency, a site down, a big payment) or when the founder asks to be called.",
    input_schema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] } }
];

async function overview() {
  const get = async t => (await db.from(t).select("*")).data || [];
  const [leads, projects, invoices, content] = await Promise.all(["leads", "projects", "invoices", "content"].map(get));
  const sum = (rows, f = "value") => rows.reduce((s, r) => s + Number(r[f] || 0), 0);
  const by = (rows, k) => rows.reduce((o, r) => (o[r[k]] = (o[r[k]] || 0) + 1, o), {});
  const now = new Date().toISOString().slice(0, 10);
  const unpaid = invoices.filter(i => i.status !== "paid");
  return {
    leads: { by_status: by(leads, "status"), open_value: sum(leads.filter(l => !["won", "lost"].includes(l.status))), won_value: sum(leads.filter(l => l.status === "won")) },
    projects: { by_status: by(projects, "status"), late: projects.filter(p => p.due && p.due < now && p.status !== "done").map(p => p.client) },
    invoices: { unpaid_total: sum(unpaid, "amount"), overdue: unpaid.filter(i => i.due && i.due < now).map(i => ({ client: i.client, amount: i.amount, due: i.due })) },
    content: { drafts: content.filter(c => c.status === "draft").length }
  };
}

const history = new Map();
async function shai(from, text) {
  const h = history.get(from) || [];
  const reply = await run({
    system: `You are Shai, chief of staff for the founder of Elham Studios, a South African software and web design studio. You are speaking to the founder on WhatsApp. Today is ${today()}. For "how is the business going" questions call overview first, then ask the relevant teams for detail. When the founder gives you new information (a lead, project, invoice, payment), ask the right team to record it, then confirm exactly what was saved. Never invent numbers; if the data is empty, say so and suggest what to log. When the sales team drafts emails, tell the founder each draft number, the recipient and the subject, and say to reply "approve N" or "reject N". Never say an email was sent unless the founder approved it. Keep replies short and plain, suitable for WhatsApp. Amounts in rand (R).`,
    messages: [...h, { role: "user", content: text }],
    tools: shaiTools,
    exec: (n, a) => n === "overview" ? overview() : n === "call_owner" ? callOwner(a.message) : askTeam(a.team, a.question)
  });
  history.set(from, [...h, { role: "user", content: text }, { role: "assistant", content: reply }].slice(-12));
  return reply;
}

/* ---------- WhatsApp Cloud API ---------- */
async function send(to, text) {
  const r = await fetch(`https://graph.facebook.com/v21.0/${E.WA_PHONE_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${E.WA_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to, type: "text", text: { body: text.slice(0, 3900) } })
  });
  if (!r.ok) console.error("WhatsApp send failed", r.status, await r.text());
}

app.get("/", (_q, s) => s.send("Elham Studios HQ is running"));

app.get("/webhook", (q, s) =>
  q.query["hub.verify_token"] === E.VERIFY_TOKEN ? s.send(q.query["hub.challenge"]) : s.sendStatus(403));

const seen = new Set();
app.post("/webhook", (q, s) => {
  if (E.APP_SECRET) {
    const sig = "sha256=" + crypto.createHmac("sha256", E.APP_SECRET).update(q.raw).digest("hex");
    const got = q.get("x-hub-signature-256") || "";
    if (got.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(sig))) return s.sendStatus(401);
  }
  s.sendStatus(200); // answer Meta right away, work after
  const m = q.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
  if (!m || seen.has(m.id)) return;
  seen.add(m.id);
  if (m.from !== E.OWNER_NUMBER) return; // only the founder can talk to the company
  (async () => {
    try {
      if (m.type !== "text") return send(m.from, "I can only read text messages for now.");
      const d = m.text.body.trim().match(/^(approve|reject)\s+(\d+)$/i);
      if (d) return send(m.from, await decideEmail(+d[2], d[1].toLowerCase() === "approve"));
      await send(m.from, await shai(m.from, m.text.body));
    } catch (e) { console.error(e); await send(m.from, "Something broke on my side. Try again in a minute."); }
  })();
});

// Morning brief: point a free scheduler (cron-job.org) at /cron/brief?key=CRON_KEY at 07:30
app.get("/cron/brief", async (q, s) => {
  if (!E.CRON_KEY || q.query.key !== E.CRON_KEY) return s.sendStatus(403);
  s.sendStatus(200);
  try { await send(E.OWNER_NUMBER, await shai(E.OWNER_NUMBER, "Give me this morning's brief: money, builds, overdue invoices, and what needs my decision.")); }
  catch (e) { console.error(e); }
});

/* ---------- dashboard API (used by index.html) ---------- */
app.use("/api", (q, s, next) => {
  s.set({ "Access-Control-Allow-Origin": E.ALLOWED_ORIGIN || "*", "Access-Control-Allow-Headers": "Content-Type, x-key", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" });
  if (q.method === "OPTIONS") return s.sendStatus(204);
  const k = Buffer.from(q.get("x-key") || ""), d = Buffer.from(E.DASH_KEY || "");
  if (!d.length || k.length !== d.length || !crypto.timingSafeEqual(k, d)) return s.sendStatus(401);
  next();
});
const wrap = f => (q, s) => f(q, s).catch(e => { console.error(e); s.status(500).json({ error: "server" }); });
app.get("/api/overview", wrap(async (_q, s) => s.json(await overview())));
app.get("/api/pending", wrap(async (_q, s) => s.json((await db.from("emails").select("id,to_email,subject,body").eq("status", "pending").order("id")).data || [])));
app.post("/api/email/:id/:d", wrap(async (q, s) => s.json({ result: await decideEmail(+q.params.id, q.params.d === "approve") })));
app.post("/api/chat", wrap(async (q, s) => s.json({ reply: await shai("dashboard", String(q.body?.text || "").slice(0, 2000)) })));

app.listen(E.PORT || 3000, () => console.log("HQ up"));
