import fs from "node:fs";
import path from "node:path";
import { GoogleGenAI } from "@google/genai";

const MAX_IMAGE_BASE64_LENGTH = 8 * 1024 * 1024; // ~6MB decoded limit safety guard

function loadQuestionsBank() {
  try {
    const bankPath = path.resolve(process.cwd(), "questions_bank.json");
    if (fs.existsSync(bankPath)) {
      const raw = fs.readFileSync(bankPath, "utf8");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : parsed.questions || [];
    }
  } catch (err) {
    console.error("Failed to read questions_bank.json:", err?.message || err);
  }
  return [];
}

function findMatchingBankItems(questionText, bank) {
  if (!questionText || !Array.isArray(bank) || bank.length === 0) return [];
  const qLower = questionText.toLowerCase().trim();
  const words = qLower
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2);

  return bank
    .map((item) => {
      const text = JSON.stringify(item).toLowerCase();
      let score = 0;
      if (qLower.length > 5 && text.includes(qLower)) score += 10;
      for (const w of words) {
        if (text.includes(w)) score += 1;
      }
      return { item, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((entry) => entry.item);
}

export default async (req) => {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Content-Type": "application/json; charset=utf-8",
  };
  const json = (body, status = 200) => Response.json(body, { status, headers });

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }

  if (req.method !== "POST") {
    return json({ error: "Method Not Allowed. Use POST." }, 405);
  }

  if (!process.env.GEMINI_API_KEY) {
    return json(
      { error: "إعداد مفتاح الذكاء الاصطناعي (GEMINI_API_KEY) غير مكتمل في الخادم." },
      500
    );
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "يرجى إرسال طلب بصيغة JSON صحيحة." }, 400);
  }

  try {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ error: "يرجى إرسال طلب بصيغة JSON صحيحة." }, 400);
    }
    if (
      (body.question != null && typeof body.question !== "string") ||
      (body.prompt != null && typeof body.prompt !== "string") ||
      (body.imageBase64 != null && typeof body.imageBase64 !== "string") ||
      (body.mimeType != null && typeof body.mimeType !== "string")
    ) {
      return json({ error: "يجب أن تكون حقول السؤال والصورة ونوع الملف نصوصاً صحيحة." }, 400);
    }

    const question = (body.question || body.prompt || "").trim();
    const rawImage = (body.imageBase64 || "").trim();
    const imageBase64 = rawImage ? rawImage : null;
    const mimeType = (body.mimeType || "image/jpeg").trim();

    if (!question && !imageBase64) {
      return json({ error: "يرجى إدخال نص السؤال أو إرفاق صورة للسؤال." }, 400);
    }

    const cleanBase64 = imageBase64
      ? imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "")
      : null;

    if (cleanBase64 && cleanBase64.length > MAX_IMAGE_BASE64_LENGTH) {
      return json({ error: "حجم الصورة كبير جداً، يرجى ضغط الصورة وإعادة المحاولة." }, 400);
    }

    const bank = loadQuestionsBank();
    const matchedItems = findMatchingBankItems(question, bank);

    const parts = [];
    let systemPrompt = [
      "أنت مساعد أكاديمي دقيق وموثوق لطلاب الجامعات.",
      "أجب عن السؤال بوضوح واختصار: ابدأ بالإجابة النهائية المباشرة، ثم اذكر شرحاً مبسطاً يوضح السبب.",
      "استخدم اللغة نفسها التي كُتب بها السؤال.",
      "إذا وُجدت مراجع مطابقة في بنك الأسئلة، فاعتمد عليها كمرجع أولي مع التأكد من دقة الإجابة."
    ].join("\n");

    if (matchedItems.length > 0) {
      systemPrompt += `\n\nمراجع محتملة من بنك الأسئلة:\n${JSON.stringify(matchedItems, null, 2)}`;
    }

    parts.push({
      text: `${systemPrompt}\n\nالسؤال:\n${question || "حل السؤال الظاهر في الصورة بدقة ووضوح."}`,
    });

    if (cleanBase64) {
      parts.push({
        inlineData: {
          mimeType,
          data: cleanBase64,
        },
      });
    }

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const result = await ai.models.generateContent({
      model: "gemini-3.5-flash-lite",
      contents: [{ role: "user", parts }],
    });

    const answer = result.text?.trim() || "لم يتم استلام نص إجابة.";

    return json({
      answer,
      matchedFromBank: matchedItems.length > 0,
      matchesCount: matchedItems.length,
    });
  } catch (err) {
    const status =
      Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599
        ? err.status
        : 500;
    const details = err?.message || String(err);
    return json(
      { error: `تعذر حل السؤال حاليًا (${details}). حاول مرة أخرى لاحقًا.` },
      status
    );
  }
};
