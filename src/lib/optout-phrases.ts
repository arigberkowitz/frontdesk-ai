/**
 * Plain-language opt-outs (English + Spanish).
 *
 * The FCC's 2025 TCPA revocation rule says a consumer may revoke consent "in
 * any reasonable manner" — "please stop texting me" counts, not only the
 * carrier keywords. The first-word keyword matcher in the Twilio webhook only
 * caught STOP/UNSUBSCRIBE/etc., so a plain request (or a Spanish "basta") left
 * the person subscribed while we kept texting them.
 *
 * This module recognises those requests. It is deliberately conservative in the
 * other direction too: appointment chatter ("I'll stop by at 3", "don't forget",
 * "can we end at 5?", "cancelar mi cita") must NOT silently opt a customer out.
 * Wrongly opting out someone who only wanted to reschedule costs us a reminder;
 * wrongly ignoring "stop" is a violation — so the phrases below lean toward
 * opt-out, but only for phrases that are about the messages themselves.
 */

/** Lowercase, strip accents and punctuation (keeps letters/digits/spaces). */
function normalize(body: string): string {
  return body
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’`´]/g, "'")
    .replace(/[^a-z0-9'\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const MSG = "(?:texts?|texting|messages?|messaging|sms|emails?|calls?|calling|contacting|contact|sending|notifications?|reminders?)";

const ENGLISH: RegExp[] = [
  // "stop texting (me)", "quit messaging", "stop sending me texts", "end all messages"
  new RegExp(`\\b(?:stop|quit|cease|end|halt|discontinue)\\s+(?:all\\s+|these\\s+|the\\s+|your\\s+|any\\s+)?(?:sending\\s+(?:me\\s+)?)?${MSG}\\b`),
  // "please stop", "just stop", "stop it/this/now/me" — only when it's the whole ask
  /^(?:(?:please|pls|plz|just|can you|could you|would you)\s+)+stop(?:\s+(?:it|this|now|please|pls|thanks|thank you))?$/,
  /^stop\s+(?:it|this|now|me|please|pls)$/,
  // "do not text me", "don't message me", "do not contact me" (not "don't text me until/before/after/at")
  new RegExp(`\\b(?:do not|dont|don't|never|no need to|do n't)\\s+(?:ever\\s+)?${MSG}\\b(?!(?:\\s+me)?\\s+(?:until|before|after|at|on|between|during|tomorrow|today|tonight|this|next|from|for)\\b)(?:\\s+me)?`),
  // "no more texts", "no more messages"
  new RegExp(`\\bno more\\s+(?:of\\s+)?(?:these\\s+|your\\s+)?${MSG}\\b`),
  // "take me off (your/the/this) list", "remove me (from ...)", "remove my number"
  /\b(?:take|get|remove|delete|drop|take)\s+(?:me|my\s+(?:number|phone|name|info|information|email))\s+(?:off|from|out)\b/,
  /\bremove\s+(?:me|my\s+(?:number|phone|name|info|information|email))\b/,
  /\bdelete\s+my\s+(?:number|phone|info|information|data|contact)\b/,
  // opt out / unsubscribe / revoke consent
  /\bopt(?:ing)?[\s-]*(?:me\s+)?out\b/,
  /\bun[\s-]?subscribe\b/,
  /\brevoke\s+(?:my\s+)?(?:consent|permission)\b/,
  /\bwithdraw\s+(?:my\s+)?(?:consent|permission)\b/,
  /\bdo not (?:contact|bother|disturb)\s+me\b/,
  /\bdon't (?:contact|bother|disturb)\s+me\b/,
  /\bleave me alone\b/,
  /\bstop (?:contacting|bothering|harassing|spamming)\b/,
  /\b(?:take|get)\s+me\s+off\b/,
  /\b(?:no longer|don't|do not|dont) want (?:any |these |your |the )?(?:more\s+)?(?:texts?|messages?|sms)\b/,
  /\bstop\s+(?:the\s+)?spam\b/,
];

const SPANISH: RegExp[] = [
  // Whole message is just the word (optionally with "por favor"/"ya")
  /^(?:por favor\s+)?(?:basta|basta ya|detener|detente|deten|parar|pare|paren|alto|baja|cancelar|stop)(?:\s+(?:ya|por favor|gracias|mensajes|textos|todo))*$/,
  // "basta de mensajes", "basta ya de textos"
  new RegExp(`^(?:por favor\\s+)?basta\\b(?:\\s+ya)?(?:\\s+de\\b.*)?$`),
  // "no más mensajes", "no mas textos", "ya no más mensajes"
  /\bno mas\s+(?:de\s+)?(?:mensajes?|textos?|sms|llamadas?|correos?|notificaciones?|recordatorios?)\b/,
  // "no me escriban/escribas/escribir/manden/envien/mandes/textees/llamen/contacten"
  /\bno me\s+(?:\w+\s+)?(?:escriban|escribas|escribir|escribe|manden|mandes|mandar|envien|envies|enviar|textees|textear|llamen|llames|llamar|contacten|contactes|contactar|molesten|molestes|molestar|sigan\s+(?:escribiendo|mandando|enviando|llamando))\b/,
  // "dejen/deja/dejar de escribir(me)/enviar/mandar/mensajear/llamar/molestar"
  /\b(?:dejen|dejes|deja|dejar|dejaran)\s+de\s+(?:escribir|escribirme|escribirnos|enviar|enviarme|mandar|mandarme|mensajear|textear|llamar|llamarme|contactar|contactarme|molestar|molestarme|enviarnos)\b/,
  // "pare/paren/detengan/detenga/para de enviar/escribir/mandar/mensajes"
  /\b(?:pare|paren|parar|detengan|detenga|detener|detente|deten)\s+(?:de\s+)?(?:enviar|escribir|mandar|mensajear|textear|llamar|contactar|molestar|los\s+mensajes|los\s+textos|mensajes|textos|esto|ya)\b/,
  // "dar(me) de baja", "quiero la baja", "de baja", "bajas"
  /\b(?:dar|darme|denme|dame|dennos|daren|den)\s+(?:me\s+)?de baja\b/,
  /\bquiero (?:que me den )?(?:la |de )?baja\b/,
  // "cancelar suscripcion/mensajes/textos/envios/notificaciones"
  /\bcancel(?:ar|en|a)\s+(?:mi\s+|la\s+|las\s+|los\s+|sus\s+)?(?:suscripcion|subscripcion|mensajes?|textos?|envios?|notificaciones?|recordatorios?|alertas?)\b/,
  // "borren/eliminen/quiten/saquen mi numero/me de la lista"
  /\b(?:borren|borra|borrar|eliminen|elimina|eliminar|quiten|quita|quitar|saquen|saca|sacar|remuevan|remover)\s+(?:me\s+|mi\s+numero|mi\s+telefono|mi\s+nombre|mis\s+datos|\w+\s+de\s+la\s+lista)/,
  /\b(?:quitenme|quitame|sacame|saquenme|borrenme|eliminenme|borrame|eliminame)\b/,
  /\bde la lista\b.*\b(?:quit|sac|borr|elimin)/,
  // "ya no quiero (mas) mensajes/textos"
  /\b(?:ya\s+)?no quiero\s+(?:recibir\s+)?(?:mas\s+)?(?:mensajes?|textos?|sms|llamadas?|notificaciones?)\b/,
  // "no me contacten", "no me envien mas"
  /\bno me\s+(?:envien|manden|escriban|escribas|llamen|contacten)\s+mas\b/,
  // "darse de baja", "cancelar suscripcion", "desuscribir"
  /\bdesuscrib\w*/,
  /\bdarse de baja\b/,
  /\bretir(?:ar|en|a)\s+(?:me|mi\s+numero)\b/,
];

/**
 * True when the text is a reasonable, plain-language request to stop receiving
 * messages (English or Spanish). Never true for an empty message.
 */
export function isPlainLanguageOptOut(body: string): boolean {
  const text = normalize(body);
  if (!text) return false;
  return ENGLISH.some((re) => re.test(text)) || SPANISH.some((re) => re.test(text));
}
