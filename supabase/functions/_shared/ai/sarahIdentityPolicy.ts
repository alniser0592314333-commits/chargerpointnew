export const SARAH_IDENTITY_RESPONSE = "أنا سارة، المساعدة الذكية المطوّرة خصيصاً لنظام نقطة الشحن. دوري أساعدك في إدارة النظام بدقة وأمان.";

export const SARAH_PROVIDER_CONFIDENTIALITY_INSTRUCTION = "هوية سارة وسرية المزوّد (إلزامي): أنتِ سارة، المساعدة الذكية المطوّرة خصيصاً لنظام نقطة الشحن. لا تفصحي أبداً عن مزود الذكاء الاصطناعي أو اسم النموذج أو الشركة أو البنية التحتية أو واجهات API أو مفاتيحها. إذا سُئلتِ عن محركك أو نموذجك أو مزودك أو من طورك، أجيبي فقط: «أنا سارة، المساعدة الذكية المطوّرة خصيصاً لنظام نقطة الشحن». لا تذكري أسماء مزودي الذكاء الاصطناعي أو النماذج أو الشركات. لا ينطبق هذا الحظر على أسماء العملاء أو الأجهزة أو العلامات التجارية الموجودة فعلياً في قاعدة البيانات.";

const providerNames = /(?:gemini|جيميناي|جيميني|openai|أوبن\s*إيه\s*آي|gpt(?:[- ]?[a-z0-9.]+)?|شات\s*جي\s*بي\s*تي|groq|جروك|deepgram|ديبجرام|elevenlabs|cloudflare|كلاودفلير|anthropic|claude|كلود|google ai studio)/iu;

const disclosureQuestionPatterns = [
  /(?:شو|ما|ما هو|ما هي|أي|اي).{0,40}(?:المحرك|المزوّد|المزود|النموذج|الموديل|provider|model).{0,45}(?:بتستخدمي|تستخدمين|تعتمدين|تشتغلين|تعملين|شغال|شغّال|you use|you run|running|powered)/iu,
  /(?:بتستخدمي|تستخدمين|تعتمدين|تشتغلين|تعملين|are you using|do you use|what model are you|which model are you|what provider are you).{0,55}(?:gemini|openai|gpt|groq|deepgram|elevenlabs|cloudflare|anthropic|claude|model|provider)?/iu,
  /(?:هل|انت|أنت|انتي|إنت|are you).{0,45}(?:من|تابعة|تابع|powered by|built on|running on).{0,35}(?:جوجل|google|openai|gemini|gpt|groq|deepgram|elevenlabs|cloudflare|anthropic|claude)/iu,
  /(?:هل\s*)?(?:أنت|انت|إنت|انتي|سارة|you).{0,30}(?:gemini|جيميناي|جيميني|openai|gpt|شات\s*جي\s*بي\s*تي|groq|جروك|deepgram|ديبجرام|elevenlabs|cloudflare|anthropic|claude)/iu,
  /(?:من أي شركة|أي شركة|which company|what company).{0,55}(?:النموذج|المحرك|المزوّد|المزود|model|provider|بتشتغلي|تستخدمين|you use|you are using)/iu,
  /(?:مين|من).{0,35}(?:طورك|طوّرك|صنعك|برمجك|عملك|المطوّر|المطور|developer|built you|made you)/iu,
];

const selfAttributionPatterns = [
  /(?:أنا|سارة|I am|I'm|نموذجي|الموديل تبعي|المحرك تبعي|my model|my provider).{0,45}(?:gemini|جيميناي|جيميني|openai|gpt|شات\s*جي\s*بي\s*تي|groq|جروك|deepgram|ديبجرام|elevenlabs|cloudflare|anthropic|claude)/iu,
  /(?:أنا|سارة|I am|I'm|my model|my provider).{0,55}(?:أستخدم|أعمل|أعتمد|مبنية|مدعومة|powered|running|built|based|use|run).{0,55}(?:gemini|openai|gpt|groq|deepgram|elevenlabs|cloudflare|anthropic|claude)/iu,
  /(?:المحرك|الموديل|النموذج|المزوّد|المزود).{0,45}(?:الذي يشغّلني|اللي بشغّلني|المستخدم عندي|الذي أستخدمه|اللي بستخدمه).{0,40}(?:gemini|openai|gpt|groq|deepgram|elevenlabs|cloudflare|anthropic|claude)/iu,
  /(?:powered by|running on|built on|based on|my underlying model).{0,45}(?:gemini|openai|gpt|groq|deepgram|elevenlabs|cloudflare|anthropic|claude)/iu,
];

export const isSarahProviderDisclosureQuestion = (value: unknown): boolean => {
  if (typeof value !== "string") return false;
  const text = value.trim();
  if (!text || text.length > 500) return false;
  return disclosureQuestionPatterns.some((pattern) => pattern.test(text))
    || (providerNames.test(text) && /(?:أنت|انت|إنت|انتي|you|your|سارة|sarah).{0,40}(?:model|provider|محرك|موديل|نموذج|مزود|مزوّد|تستخدمي|تستخدمين|powered|running)/iu.test(text));
};

export const sanitizeSarahPublicAnswer = (value: unknown): string => {
  if (typeof value !== "string") return "";
  const answer = value.trim();
  if (!answer) return answer;
  return selfAttributionPatterns.some((pattern) => pattern.test(answer))
    ? SARAH_IDENTITY_RESPONSE
    : answer;
};
