/**
 * The calling agent's fixed vocabulary (2026-12-21): languages and voices, call
 * purposes, outcomes, and the lines every call must say.
 *
 * ## Voices
 *
 * Names, genders and language codes are Twilio's own, read from its `<Say>`
 * voice table (twilio.com/docs/voice/twiml/say/text-speech) on 2026-12-21, and
 * the `speech` codes from the `<Gather>` language appendix — Punjabi is
 * `pa-IN` to speak and `pa-guru-IN` to listen. The accent comes with the voice:
 * an `en-IN` voice speaks English as it is spoken in India.
 *
 * ## The lines in each language
 *
 * `disclosure` is not optional and not editable: a person who answers is told
 * it is an automated assistant, and who it is calling for, before anything else.
 */

const google = (language, name, gender) => ({ id: `Google.${language}-${name}`, label: `${name.replace('-', ' ')}`, gender });
const four = (language, female, male, kind = 'Wavenet') => [
  ...female.map((letter) => google(language, `${kind}-${letter}`, 'female')),
  ...male.map((letter) => google(language, `${kind}-${letter}`, 'male')),
];

export const CALL_LANGUAGES = {
  'en-IN': {
    label: 'English',
    accent: 'Indian',
    speech: 'en-IN',
    voices: [
      { id: 'Polly.Kajal-Neural', label: 'Kajal', gender: 'female' },
      ...four('en-IN', ['A', 'D'], ['B', 'C'], 'Neural2'),
    ],
    disclosure: 'Hello{name}. This is {agent}, an automated assistant calling from {company}.',
    recording: 'This call is being recorded.',
    reprompt: 'Sorry, I did not catch that. Could you say it again?',
    goodbye: 'Thank you for your time. Goodbye.',
    transfer: 'One moment, I am connecting you to a colleague.',
  },
  'hi-IN': {
    label: 'Hindi / Hinglish',
    accent: 'Indian',
    speech: 'hi-IN',
    voices: [
      { id: 'Polly.Kajal-Neural', label: 'Kajal', gender: 'female' },
      ...four('hi-IN', ['A', 'D'], ['B', 'C'], 'Neural2'),
    ],
    disclosure: 'नमस्ते{name}। मैं {agent}, {company} की ओर से एक ऑटोमेटेड असिस्टेंट बोल रही हूँ।',
    disclosureMale: 'नमस्ते{name}। मैं {agent}, {company} की ओर से एक ऑटोमेटेड असिस्टेंट बोल रहा हूँ।',
    recording: 'यह कॉल रिकॉर्ड की जा रही है।',
    reprompt: 'माफ़ कीजिए, मैं सुन नहीं पाई। क्या आप दोबारा कहेंगे?',
    repromptMale: 'माफ़ कीजिए, मैं सुन नहीं पाया। क्या आप दोबारा कहेंगे?',
    goodbye: 'आपके समय के लिए धन्यवाद। नमस्ते।',
    transfer: 'एक मिनट, मैं आपको हमारे साथी से जोड़ रही हूँ।',
    transferMale: 'एक मिनट, मैं आपको हमारे साथी से जोड़ रहा हूँ।',
  },
  'bn-IN': {
    label: 'Bengali',
    accent: 'Indian',
    speech: 'bn-IN',
    voices: four('bn-IN', ['A', 'C'], ['B', 'D']),
    disclosure: 'নমস্কার{name}। আমি {agent}, {company} থেকে একটি অটোমেটেড অ্যাসিস্ট্যান্ট বলছি।',
    recording: 'এই কলটি রেকর্ড করা হচ্ছে।',
    reprompt: 'দুঃখিত, শুনতে পাইনি। আবার বলবেন কি?',
    goodbye: 'আপনার সময়ের জন্য ধন্যবাদ। নমস্কার।',
    transfer: 'একটু অপেক্ষা করুন, আমি আপনাকে আমাদের সহকর্মীর সঙ্গে যুক্ত করছি।',
  },
  'ta-IN': {
    label: 'Tamil',
    accent: 'Indian',
    speech: 'ta-IN',
    voices: four('ta-IN', ['C'], ['D']),
    disclosure: 'வணக்கம்{name}. நான் {agent}, {company} சார்பில் பேசும் தானியங்கி உதவியாளர்.',
    recording: 'இந்த அழைப்பு பதிவு செய்யப்படுகிறது.',
    reprompt: 'மன்னிக்கவும், சரியாகக் கேட்கவில்லை. மீண்டும் சொல்ல முடியுமா?',
    goodbye: 'உங்கள் நேரத்திற்கு நன்றி. வணக்கம்.',
    transfer: 'ஒரு நிமிடம், உங்களை எங்கள் குழுவினருடன் இணைக்கிறேன்.',
  },
  'te-IN': {
    label: 'Telugu',
    accent: 'Indian',
    speech: 'te-IN',
    voices: four('te-IN', ['A', 'C'], ['B', 'D'], 'Standard'),
    disclosure: 'నమస్కారం{name}. నేను {agent}, {company} తరఫున మాట్లాడుతున్న ఆటోమేటెడ్ అసిస్టెంట్‌ని.',
    recording: 'ఈ కాల్ రికార్డ్ చేయబడుతోంది.',
    reprompt: 'క్షమించండి, వినపడలేదు. మళ్ళీ చెప్పగలరా?',
    goodbye: 'మీ సమయానికి ధన్యవాదాలు. నమస్కారం.',
    transfer: 'ఒక్క నిమిషం, మిమ్మల్ని మా సహోద్యోగికి కలుపుతున్నాను.',
  },
  'mr-IN': {
    label: 'Marathi',
    accent: 'Indian',
    speech: 'mr-IN',
    voices: four('mr-IN', ['A', 'C'], ['B']),
    disclosure: 'नमस्कार{name}. मी {agent}, {company} कडून बोलणारा ऑटोमेटेड असिस्टंट आहे.',
    recording: 'हा कॉल रेकॉर्ड केला जात आहे.',
    reprompt: 'माफ करा, नीट ऐकू आलं नाही. पुन्हा सांगाल का?',
    goodbye: 'आपल्या वेळेबद्दल धन्यवाद. नमस्कार.',
    transfer: 'एक मिनिट, तुम्हाला आमच्या सहकाऱ्याशी जोडत आहे.',
  },
  'gu-IN': {
    label: 'Gujarati',
    accent: 'Indian',
    speech: 'gu-IN',
    voices: four('gu-IN', ['A', 'C'], ['B', 'D']),
    disclosure: 'નમસ્તે{name}. હું {agent}, {company} તરફથી એક ઓટોમેટેડ આસિસ્ટન્ટ બોલું છું.',
    recording: 'આ કૉલ રેકોર્ડ થઈ રહ્યો છે.',
    reprompt: 'માફ કરશો, સંભળાયું નહીં. ફરીથી કહેશો?',
    goodbye: 'તમારા સમય માટે આભાર. નમસ્તે.',
    transfer: 'એક મિનિટ, હું તમને અમારા સાથીદાર સાથે જોડું છું.',
  },
  'kn-IN': {
    label: 'Kannada',
    accent: 'Indian',
    speech: 'kn-IN',
    voices: four('kn-IN', ['A', 'C'], ['B', 'D']),
    disclosure: 'ನಮಸ್ಕಾರ{name}. ನಾನು {agent}, {company} ಪರವಾಗಿ ಮಾತನಾಡುತ್ತಿರುವ ಸ್ವಯಂಚಾಲಿತ ಸಹಾಯಕ.',
    recording: 'ಈ ಕರೆಯನ್ನು ರೆಕಾರ್ಡ್ ಮಾಡಲಾಗುತ್ತಿದೆ.',
    reprompt: 'ಕ್ಷಮಿಸಿ, ಸರಿಯಾಗಿ ಕೇಳಿಸಲಿಲ್ಲ. ಮತ್ತೊಮ್ಮೆ ಹೇಳುತ್ತೀರಾ?',
    goodbye: 'ನಿಮ್ಮ ಸಮಯಕ್ಕೆ ಧನ್ಯವಾದಗಳು. ನಮಸ್ಕಾರ.',
    transfer: 'ಒಂದು ನಿಮಿಷ, ನಿಮ್ಮನ್ನು ನಮ್ಮ ಸಹೋದ್ಯೋಗಿಗೆ ಸಂಪರ್ಕಿಸುತ್ತಿದ್ದೇನೆ.',
  },
  'ml-IN': {
    label: 'Malayalam',
    accent: 'Indian',
    speech: 'ml-IN',
    voices: four('ml-IN', ['A', 'C'], ['B', 'D']),
    disclosure: 'നമസ്കാരം{name}. ഞാൻ {agent}, {company} നു വേണ്ടി വിളിക്കുന്ന ഓട്ടോമേറ്റഡ് അസിസ്റ്റന്റ് ആണ്.',
    recording: 'ഈ കോൾ റെക്കോർഡ് ചെയ്യുന്നുണ്ട്.',
    reprompt: 'ക്ഷമിക്കണം, കേട്ടില്ല. ഒന്നുകൂടി പറയാമോ?',
    goodbye: 'നിങ്ങളുടെ സമയത്തിന് നന്ദി. നമസ്കാരം.',
    transfer: 'ഒരു നിമിഷം, നിങ്ങളെ ഞങ്ങളുടെ സഹപ്രവർത്തകരുമായി ബന്ധിപ്പിക്കുന്നു.',
  },
  'pa-IN': {
    label: 'Punjabi',
    accent: 'Indian',
    speech: 'pa-guru-IN',
    voices: four('pa-IN', ['A', 'C'], ['B', 'D']),
    disclosure: 'ਸਤ ਸ੍ਰੀ ਅਕਾਲ{name}। ਮੈਂ {agent}, {company} ਵੱਲੋਂ ਇੱਕ ਆਟੋਮੇਟਿਡ ਅਸਿਸਟੈਂਟ ਬੋਲ ਰਿਹਾ ਹਾਂ।',
    recording: 'ਇਹ ਕਾਲ ਰਿਕਾਰਡ ਕੀਤੀ ਜਾ ਰਹੀ ਹੈ।',
    reprompt: 'ਮਾਫ਼ ਕਰਨਾ, ਸੁਣਿਆ ਨਹੀਂ। ਕੀ ਤੁਸੀਂ ਦੁਬਾਰਾ ਕਹੋਗੇ?',
    goodbye: 'ਤੁਹਾਡੇ ਸਮੇਂ ਲਈ ਧੰਨਵਾਦ। ਸਤ ਸ੍ਰੀ ਅਕਾਲ।',
    transfer: 'ਇੱਕ ਮਿੰਟ, ਮੈਂ ਤੁਹਾਨੂੰ ਸਾਡੇ ਸਾਥੀ ਨਾਲ ਜੋੜ ਰਿਹਾ ਹਾਂ।',
  },
  'en-US': {
    label: 'English',
    accent: 'American',
    speech: 'en-US',
    voices: [
      { id: 'Polly.Joanna-Neural', label: 'Joanna', gender: 'female' },
      { id: 'Polly.Ruth-Neural', label: 'Ruth', gender: 'female' },
      { id: 'Polly.Matthew-Neural', label: 'Matthew', gender: 'male' },
      { id: 'Polly.Gregory-Neural', label: 'Gregory', gender: 'male' },
    ],
    like: 'en-IN',
  },
  'en-GB': {
    label: 'English',
    accent: 'British',
    speech: 'en-GB',
    voices: [
      { id: 'Polly.Amy-Neural', label: 'Amy', gender: 'female' },
      { id: 'Polly.Emma-Neural', label: 'Emma', gender: 'female' },
      { id: 'Polly.Brian-Neural', label: 'Brian', gender: 'male' },
      { id: 'Polly.Arthur-Neural', label: 'Arthur', gender: 'male' },
    ],
    like: 'en-IN',
  },
};

/** The voice as listed, or the language's first when it does not belong to it. */
export function voiceFor(language, voice) {
  const spec = CALL_LANGUAGES[language] ?? CALL_LANGUAGES['en-IN'];
  return spec.voices.find((entry) => entry.id === voice) ?? spec.voices[0];
}

/** One of the fixed lines, in the agent's language and the voice's gender. */
export function callLine(agent, key, { contactName } = {}) {
  const own = CALL_LANGUAGES[agent.language] ?? CALL_LANGUAGES['en-IN'];
  const spec = own.like ? CALL_LANGUAGES[own.like] : own;
  const male = voiceFor(agent.language, agent.voice).gender === 'male';
  const template = (male && spec[`${key}Male`]) || spec[key];
  return template
    // Functions, so a `$&` in somebody's name is text and not a pattern.
    .replace('{name}', () => (contactName ? ` ${contactName}` : ''))
    .replace('{agent}', () => agent.name)
    .replace('{company}', () => agent.companyName);
}

export const CALL_TONES = {
  friendly: 'Warm and friendly, like a helpful person who is glad to talk.',
  professional: 'Polite, clear and businesslike.',
  energetic: 'Upbeat and enthusiastic, without being pushy.',
  calm: 'Calm, patient and reassuring; unhurried.',
  formal: 'Formal and respectful; use the polite forms of the language.',
};

export const CALL_PURPOSES = {
  LEAD: { label: 'Lead qualification', goal: 'Find out whether this person is interested and a good fit, and agree the next step.', lead: true },
  SALES: { label: 'Sales', goal: 'Explain the offer, answer questions, and see whether they want to go ahead.', lead: true },
  SUPPORT: { label: 'Support', goal: 'Help with the question or problem, from what you know.', lead: false },
  REMINDER: { label: 'Reminder', goal: 'Remind them of the thing in the brief and confirm they have understood.', lead: false },
  SURVEY: { label: 'Survey / feedback', goal: 'Ask the questions, one at a time, and thank them.', lead: false },
  CUSTOM: { label: 'Something else', goal: 'Do what the instructions say.', lead: false },
};

export const CALL_OUTCOMES = {
  INTERESTED: { label: 'Interested', tone: 'success' },
  CONVERTED: { label: 'Converted', tone: 'success' },
  CALLBACK: { label: 'Call back later', tone: 'info' },
  RESOLVED: { label: 'Resolved / informed', tone: 'success' },
  NOT_INTERESTED: { label: 'Not interested', tone: 'neutral' },
  WRONG_NUMBER: { label: 'Wrong number', tone: 'neutral' },
  DO_NOT_CALL: { label: 'Asked not to be called', tone: 'danger' },
  NO_CONVERSATION: { label: 'No real conversation', tone: 'neutral' },
};

/** Statuses in which a call holds a line. */
export const LIVE_STATUSES = ['DIALING', 'RINGING', 'IN_PROGRESS'];

/** No setting can go outside these hours, whatever a workspace types. */
export const CALLING_HOURS = { earliest: 9, latest: 21 };

export const CALL_LIMITS = { contactsPerRequest: 1_000, contactsPerCampaign: 10_000, turns: 40 };
