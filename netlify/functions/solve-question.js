const fs = require("fs");
const path = require("path");

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json; charset=utf-8",
};

function loadQuestionsBank() {
  try {
    const bankPath = path.resolve(process.cwd(), "questions_bank.json");
    if (fs.existsSync(bankPath)) {
      const raw = fs.readFileSync(bankPath, "utf8");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : parsed.questions || [];
    }
  } catch (err) {
    console.error("Failed to read questions_bank.json:", err);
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

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers: CORS_HEADERS, body: "" };
  }

  if (event.httpMethod !== "POST") {
    return {
      statusCode: 405,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: "Method Not Allowed. Use POST." }),
    };
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        error: "GEMINI_API_KEY is not configured in Netlify Environment Variables.",
      }),
    };
  }

  try {
    const body = JSON.parse(event.body || "{}");
    const question = (body.question || body.prompt || "").trim();
    const imageBase64 = body.imageBase64 || null;
    const mimeType = body.mimeType || "image/jpeg";

    if (!question && !imageBase64) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: "Please provide a question text or an image." }),
      };
    }

    const bank = loadQuestionsBank();
    const matchedItems = findMatchingBankItems(question, bank);

    const parts = [];
    let systemPrompt =
      "أنت مساعد أكاديمي دقيق. أجب عن السؤال بوضوح واختصار مع ذكر الإجابة النهائية وشرح مبسط، وباللغة نفسها التي كُتب بها السؤال.";

    if (matchedItems.length > 0) {
      systemPrompt += `\n\nمراجع محتملة من بنك الأسئلة:\n${JSON.stringify(matchedItems, null, 2)}`;
    }

    parts.push({
      text: `${systemPrompt}\n\nالسؤال:\n${question || "حل السؤال الظاهر في الصورة بدقة."}`,
    });

    if (imageBase64) {
      const cleanBase64 = imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
      parts.push({
        inlineData: {
          mimeType,
          data: cleanBase64,
        },
      });
    }

    const modelName = "gemini-2.5-flash";
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const geminiRes = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
      }),
    });

    const geminiData = await geminiRes.json();

    if (!geminiRes.ok) {
      return {
        statusCode: geminiRes.status,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          error: geminiData?.error?.message || "Gemini API request failed.",
          details: geminiData,
        }),
      };
    }

    const answer =
      geminiData?.candidates?.[0]?.content?.parts
        ?.map((p) => p.text || "")
        .join("\n")
        .trim() || "لم يتم استلام نص إجابة.";

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        answer,
        matchedFromBank: matchedItems.length > 0,
        matchesCount: matchedItems.length,
      }),
    };
  } catch (err) {
    console.error("Function error:", err);
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        error: "Internal server error while solving question.",
        message: err.message,
      }),
    };
  }
};
