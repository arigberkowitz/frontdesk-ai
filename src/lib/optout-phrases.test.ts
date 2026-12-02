import { describe, expect, it } from "vitest";
import { isPlainLanguageOptOut } from "@/lib/optout-phrases";
import { optOutKeyword } from "@/app/api/webhooks/twilio/route";

describe("plain-language English opt-outs (FCC 2025 revocation rule)", () => {
  it.each([
    "Please stop texting me",
    "stop texting",
    "Stop sending me messages",
    "please stop",
    "Just stop.",
    "do not text me",
    "Don't text me again",
    "don’t message me",
    "Take me off your list",
    "take me off the list please",
    "remove me from your list",
    "Remove my number",
    "opt out",
    "I want to opt-out",
    "unsubscribe me",
    "no more texts",
    "No more messages please",
    "I no longer want these texts",
    "leave me alone",
    "revoke my consent",
    "stop contacting me",
  ])("%s", (body) => {
    expect(isPlainLanguageOptOut(body)).toBe(true);
    expect(optOutKeyword(body)).toMatch(/^(stop|stopall|unsubscribe)$/);
  });
});

describe("plain-language Spanish opt-outs", () => {
  it.each([
    "basta",
    "Basta!",
    "¡Basta ya!",
    "basta de mensajes",
    "detener",
    "Detente",
    "parar",
    "pare por favor",
    "No más mensajes",
    "no mas mensajes por favor",
    "no me escriban más",
    "No me escriban",
    "no me manden mensajes",
    "dejen de escribir",
    "Dejen de escribirme por favor",
    "deja de enviar mensajes",
    "cancelar",
    "cancelar suscripción",
    "quiero cancelar los mensajes",
    "dar de baja",
    "denme de baja",
    "bórrenme de la lista",
    "quítenme de la lista",
    "ya no quiero mensajes",
    "no quiero más textos",
  ])("%s", (body) => {
    expect(isPlainLanguageOptOut(body)).toBe(true);
    expect(optOutKeyword(body)).toMatch(/^(stop|cancel)$/);
  });
});

describe("ordinary appointment texts are NOT opt-outs", () => {
  it.each([
    "Yes",
    "YES thanks",
    "Confirmed, see you Thursday",
    "I'll stop by at 3",
    "can we move it to 3pm?",
    "Don't forget to bring the invoice",
    "Don't text me before 9am",
    "do not text me until tomorrow",
    "I can't make it, can we end the appointment at 5?",
    "Please remove the old filter when you come",
    "Is this the number to text for a quote?",
    "stop by tomorrow?",
    "Thank you so much, you guys are the best",
    "Sí, confirmo mi cita",
    "Gracias, nos vemos el jueves",
    "Quiero cancelar mi cita",
    "¿Puedo cambiar la cita para el viernes?",
    "no me gusta el horario de las 3",
    "para mañana a las 10",
    "👍",
    "",
  ])("%s", (body) => {
    expect(isPlainLanguageOptOut(body)).toBe(false);
  });

  it("keeps the exact carrier keywords and START/HELP labels unchanged", () => {
    expect(optOutKeyword("STOP")).toBe("stop");
    expect(optOutKeyword("STOP ALL")).toBe("stopall");
    expect(optOutKeyword("START")).toBe("start");
    expect(optOutKeyword("Help!")).toBe("help");
    expect(optOutKeyword("YES")).toBe("yes");
    expect(optOutKeyword("Thanks, see you Thursday")).toBe("thanks");
  });

  it("treats START followed by a plain-language stop as a stop (safe direction)", () => {
    expect(optOutKeyword("start... actually please don't text me")).toBe("stop");
  });
});
