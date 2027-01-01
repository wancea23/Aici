import "server-only";
import nodemailer from "nodemailer";
import { mailEnv } from "@/server/env";

export type Mail = { to: string; subject: string; text: string };

let transport: ReturnType<typeof nodemailer.createTransport> | null = null;

// Without SMTP_HOST, development prints each message in the terminal. Production refuses.
export function canSendMail() {
  return Boolean(mailEnv().SMTP_HOST) || process.env.NODE_ENV !== "production";
}

// Links in emails start from APP_URL and never from the Host header of the request,
// or a forged header could mail someone a working token that points to another site.
export function appUrl(req: Request): string | null {
  const { APP_URL } = mailEnv();
  if (APP_URL) return APP_URL.replace(/\/+$/, "");
  return process.env.NODE_ENV === "production" ? null : new URL(req.url).origin;
}

// Only these three go on to the server log. The rest of the error repeats the answer of the mail
// server, and that often names the address of the person the mail was for.
function mailProblem(err: unknown) {
  const { code, command, responseCode } = (err ?? {}) as { code?: string; command?: string; responseCode?: number };
  return new Error(`mail not sent: ${[code, command, responseCode].filter(Boolean).join(" ") || "no code"}`);
}

export async function sendMail(mail: Mail) {
  const env = mailEnv();
  if (!env.SMTP_HOST) {
    if (process.env.NODE_ENV === "production") throw new Error("SMTP_HOST is not set");
    console.log(`\n[mail] to ${mail.to}: ${mail.subject}\n\n${mail.text}\n`);
    return;
  }
  transport ??= nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    // without these a mail server that goes silent holds the mail for 10 minutes, and the log
    // says nothing until then
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    // port 465 starts with TLS, any other port has to switch to it with STARTTLS or give up
    secure: env.SMTP_PORT === 465,
    requireTLS: true,
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS ?? "" } : undefined,
  });
  try {
    await transport.sendMail({ from: env.MAIL_FROM ?? env.SMTP_USER, ...mail });
  } catch (err) {
    throw mailProblem(err);
  }
}

export function signupMail(email: string, link: string): Mail {
  return {
    to: email,
    subject: "Confirmă contul tău Aici",
    text: [
      "Bună ziua,",
      "",
      `Cineva, probabil tu, a creat un cont Aici cu adresa ${email}.`,
      "Ca să îl confirmi, deschide linkul de mai jos și scrie parola aleasă la înregistrare:",
      "",
      link,
      "",
      "Linkul e valabil 24 de ore și merge o singură dată.",
      "Dacă nu ai creat tu contul, nu deschide linkul. Fără confirmare contul nu se creează.",
      "",
      "Echipa Aici",
    ].join("\n"),
  };
}

export function existingAccountMail(email: string, base: string): Mail {
  return {
    to: email,
    subject: "Ai deja un cont Aici",
    text: [
      "Bună ziua,",
      "",
      `Cineva a încercat să creeze un cont Aici cu adresa ${email}, dar ai deja un cont confirmat cu ea.`,
      `Te poți conecta cu parola sau cu contul social asociat aici: ${base}/sign-in`,
      "",
      "Dacă nu ai fost tu, ignoră mesajul. Contul tău nu s-a schimbat.",
      "",
      "Echipa Aici",
    ].join("\n"),
  };
}

export function passwordResetMail(email: string, link: string, minutes: number): Mail {
  return {
    to: email,
    subject: "Alege o parolă nouă pentru contul Aici",
    text: [
      "Bună ziua,",
      "",
      `Cineva, probabil tu, a cerut o parolă nouă pentru contul Aici cu adresa ${email}.`,
      "Ca să o alegi, deschide linkul de mai jos:",
      "",
      link,
      "",
      `Linkul e valabil ${minutes} minute și merge o singură dată.`,
      "Dacă nu ai cerut tu, ignoră mesajul. Parola ta rămâne aceeași.",
      "",
      "Echipa Aici",
    ].join("\n"),
  };
}

// Sent after a reset, so the owner notices if it wasn't them. disconnected: the social logins the
// reset took off. Clicking one again before the password could open a second, empty account.
export function passwordChangedMail(email: string, base: string, disconnected: string[] = []): Mail {
  return {
    to: email,
    subject: "Parola contului Aici a fost schimbată",
    text: [
      "Bună ziua,",
      "",
      `Parola contului Aici cu adresa ${email} a fost schimbată, iar contul a fost deconectat de pe toate dispozitivele.`,
      `Dacă ai fost tu, te poți conecta cu parola nouă: ${base}/sign-in`,
      ...(disconnected.length > 0
        ? [
            `Am deconectat și ${disconnected.join(" și ")} de la cont. Intră întâi cu parola nouă, apoi refă legătura din Setări cont: ${base}/profile#setari`,
          ]
        : []),
      `Dacă nu ai fost tu, cere imediat o parolă nouă: ${base}/forgot-password`,
      "",
      "Echipa Aici",
    ].join("\n"),
  };
}

// Sent when two-step sign in is turned on or off, so the owner notices if it wasn't them.
export function twoFactorMail(email: string, on: boolean, staff: boolean, base: string): Mail {
  return {
    to: email,
    subject: on ? "Verificarea în doi pași a fost activată" : "Verificarea în doi pași a fost dezactivată",
    text: [
      "Bună ziua,",
      "",
      on
        ? `Pentru contul Aici cu adresa ${email} a fost activată verificarea în doi pași. De acum, la conectare cerem și codul din aplicația de autentificare.`
        : `Pentru contul Aici cu adresa ${email} a fost dezactivată verificarea în doi pași. De acum contul se deschide doar cu parola.`,
      staff
        ? "Dacă nu ai fost tu, anunță imediat administratorul și cere un link de resetare a parolei."
        : `Dacă nu ai fost tu, schimbă imediat parola: ${base}/forgot-password`,
      "",
      "Echipa Aici",
    ].join("\n"),
  };
}

// Sent when an external sign-in provider (Google, Facebook, GitHub) is linked or removed.
export function oauthLinkMail(email: string, providerLabel: string, linked: boolean, base: string): Mail {
  return {
    to: email,
    subject: linked
      ? `Autentificarea cu ${providerLabel} a fost conectată`
      : `Autentificarea cu ${providerLabel} a fost deconectată`,
    text: [
      "Bună ziua,",
      "",
      linked
        ? `Contul tău Aici (${email}) poate fi folosit acum și pentru conectare cu ${providerLabel}.`
        : `Conectarea cu ${providerLabel} a fost eliminată din contul tău Aici (${email}), iar celelalte dispozitive au fost deconectate.`,
      `Dacă nu ai fost tu, verifică imediat setările contului: ${base}/profile#setari`,
      "",
      "Echipa Aici",
    ].join("\n"),
  };
}

export type StatusUpdate = {
  category: string;
  // the day of the report, already formatted
  reportedOn: string;
  status: string;
  statusChanged: boolean;
  hasNote: boolean;
};

// Says only that something changed. The message from the city hall stays behind the login,
// so a mailbox never holds more about the report than its category and day.
export function statusMail(email: string, update: StatusUpdate, base: string): Mail {
  const report = `„${update.category}” din ${update.reportedOn}`;
  const news = update.statusChanged
    ? [`Sesizarea ta ${report} are un status nou: ${update.status}.`]
    : [`Primăria ți-a scris despre sesizarea ta ${report}.`];
  if (update.statusChanged && update.hasNote) news.push("Primăria ți-a lăsat și un mesaj.");

  return {
    to: email,
    subject: update.statusChanged ? `Sesizarea ta: ${update.status}` : "Ai un mesaj despre sesizarea ta",
    text: [
      "Bună ziua,",
      "",
      ...news,
      `Vezi detaliile în contul tău: ${base}/profile`,
      "",
      "Primești acest email pentru că ai trimis sesizarea din contul tău Aici.",
      "",
      "Echipa Aici",
    ].join("\n"),
  };
}
