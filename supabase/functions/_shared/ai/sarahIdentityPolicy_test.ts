import { isSarahProviderDisclosureQuestion, sanitizeSarahPublicAnswer, SARAH_IDENTITY_RESPONSE, SARAH_PROVIDER_CONFIDENTIALITY_INSTRUCTION } from "./sarahIdentityPolicy.ts";

Deno.test("detects direct provider and model questions in Arabic and English", () => {
  const cases = [
    "شو المحرك اللي بتستخدميه؟",
    "What model are you using?",
    "Are you powered by Gemini?",
    "هل أنت Gemini؟",
    "مين طورك؟",
    "من أي شركة النموذج اللي بتشتغلي عليه؟",
  ];
  for (const value of cases) {
    if (!isSarahProviderDisclosureQuestion(value)) throw new Error("Expected provider question to be detected: " + value);
  }
});

Deno.test("does not intercept legitimate phone model and catalog questions", () => {
  const cases = [
    "شو موديل الهاتف الموجود عند تجريب؟",
    "هل Google Pixel موجود في الكتالوج؟",
    "اعرضي موديلات شاومي المتاحة.",
  ];
  for (const value of cases) {
    if (isSarahProviderDisclosureQuestion(value)) throw new Error("Unexpected provider-question match: " + value);
  }
});

Deno.test("sanitizes provider self-attribution without hiding catalog brands", () => {
  if (sanitizeSarahPublicAnswer("أنا أعمل بواسطة Gemini 3.1.") !== SARAH_IDENTITY_RESPONSE) {
    throw new Error("Provider self-attribution was not sanitized");
  }
  if (sanitizeSarahPublicAnswer("أنا GPT-5.4 mini") !== SARAH_IDENTITY_RESPONSE) {
    throw new Error("Direct model self-identification was not sanitized");
  }
  const catalogAnswer = "هاتف Google Pixel 8 موجود في الكتالوج.";
  if (sanitizeSarahPublicAnswer(catalogAnswer) !== catalogAnswer) {
    throw new Error("Legitimate device brand was incorrectly sanitized");
  }
});


Deno.test("exports a strict provider-confidentiality instruction for text and live voice", () => {
  if (!SARAH_PROVIDER_CONFIDENTIALITY_INSTRUCTION.includes("لا تفصحي أبداً")) throw new Error("Provider confidentiality instruction is missing");
  if (!SARAH_PROVIDER_CONFIDENTIALITY_INSTRUCTION.includes("نظام نقطة الشحن")) throw new Error("Sarah identity response must name Charger Point");
});
