/* Sends the sign-in code through Brevo's transactional email API.
   Without BREVO_API_KEY (local development) the code is printed to the console instead. */
const SENDER_EMAIL = process.env.SENDER_EMAIL || process.env.BREVO_SENDER_EMAIL || "atharvap3212@gmail.com";
const SENDER_NAME = process.env.SENDER_NAME || "Campus Vendors";

async function sendCode(to, code, target = "website") {
  const subject = `Your Campus Vendors code: ${code}`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:460px;margin:auto;padding:24px;border:1px solid #e2dacb;border-radius:14px">
    <h2 style="margin:0 0 8px;color:#16302a">Campus Vendors</h2>
    <p style="color:#3f5650">Enter this code in the Campus Vendors ${target} to sign in:</p>
    <p style="font-size:34px;font-weight:bold;letter-spacing:8px;margin:18px 0;color:#e2672b">${code}</p>
    <p style="color:#6d7f79;font-size:13px">It expires in 10 minutes. If you didn't ask for it, you can ignore this email.</p>
  </div>`;
  const text = `Your Campus Vendors code is ${code}. It expires in 10 minutes.`;

  if (!process.env.BREVO_API_KEY) {
    if (process.env.RENDER || process.env.NODE_ENV === "production") {
      console.error("BREVO_API_KEY is not set: can't email sign-in codes. Add it under your Render service → Environment.");
      throw new Error("email_not_configured");
    }
    console.log(`[dev] No BREVO_API_KEY set. Code for ${to}: ${code}`);
    return { dev: true };
  }
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    signal: AbortSignal.timeout(10_000),
    headers: { "api-key": process.env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      sender: { name: SENDER_NAME, email: SENDER_EMAIL },
      to: [{ email: to }],
      subject,
      htmlContent: html,
      textContent: text,
    }),
  });
  if (!res.ok) {
    console.error("Brevo send failed:", res.status);
    throw new Error("email_failed");
  }
  return { ok: true };
}

async function sendEmail(to, subject, text, html) {
  if (!process.env.BREVO_API_KEY) {
    if (process.env.RENDER || process.env.NODE_ENV === "production") throw new Error("email_not_configured");
    console.log(`[dev] Email to ${to}: ${subject}\n${text}`); return { dev: true };
  }
  const res = await fetch("https://api.brevo.com/v3/smtp/email", { method:"POST", signal:AbortSignal.timeout(10_000), headers:{"api-key":process.env.BREVO_API_KEY,"content-type":"application/json"}, body:JSON.stringify({sender:{name:SENDER_NAME,email:SENDER_EMAIL},to:[{email:to}],subject,textContent:text,htmlContent:html}) });
  if (!res.ok) throw new Error("email_failed"); return {ok:true};
}
function safe(s) { return String(s||"").replace(/[&<>\"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
async function sendMerchantApplication(to, a, approve, reject, remove) {
  return sendEmail(to, `Shop approval needed: ${a.name}`, `New shop: ${a.name}\nOwner: ${a.ownerEmail}\nPhone: ${a.phone}\nApprove: ${approve}\nReject: ${reject}\nDelete application: ${remove}`, `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:24px;background:#f5f0e6;color:#16302a"><h2>New shop application</h2><p><b>${safe(a.name)}</b> · ${safe(a.category)} · ${safe(a.location)}</p><p>${safe(a.ownerEmail)} · ${safe(a.phone)}</p><p><a href="${safe(approve)}" style="display:inline-block;margin:6px;padding:12px 16px;border-radius:9px;background:#16302a;color:#fff;text-decoration:none">Approve shop</a><a href="${safe(reject)}" style="display:inline-block;margin:6px;padding:12px 16px;border-radius:9px;background:#fff;color:#16302a;text-decoration:none">Reject</a><a href="${safe(remove)}" style="display:inline-block;margin:6px;padding:12px 16px;border-radius:9px;background:#f9e8d7;color:#9c4219;text-decoration:none">Delete application</a></p><small>Each link opens a confirmation page. Links are one-use and expire in 7 days.</small></div>`);
}
async function sendBanNotice(to, name, reason) { return sendEmail(to,"Campus Vendors: ordering account banned",`Hi ${name||"there"}, your account is banned from ordering now. Reason: ${reason}`,`<h2>Ordering account banned</h2><p>Hi ${safe(name||"there")}, your account has been banned from ordering now.</p><p><b>Reason:</b> ${safe(reason)}</p>`); }
async function sendMerchantDecision(to,name,decision) {
  const status = typeof decision === "boolean" ? (decision ? "approved" : "not approved") : String(decision || "updated");
  return sendEmail(to,`${name}: application ${status}`,`${name}, your shop application was ${status}.`,`<h2>${safe(name)}</h2><p>Your shop application was ${safe(status)}.</p>`);
}
async function sendMerchantDeleteAction(to, name, location, deleteUrl) {
  return sendEmail(to, `Admin action: remove ${name} from Campus Vendors`, `The shop ${name} at ${location} is approved and listed. To remove it from the app, confirm here: ${deleteUrl}\nThis link is one-use and expires in 30 days. Existing order history will be kept.`, `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:24px;background:#f5f0e6;color:#16302a"><h2>${safe(name)} is listed</h2><p>${safe(location)}</p><p>Use this admin-only action to remove the shop from the app. A confirmation page opens before the shop is deleted. Existing orders and feedback are preserved.</p><p><a href="${safe(deleteUrl)}" style="display:inline-block;padding:14px 18px;border-radius:10px;background:#9b372c;color:#fff;text-decoration:none">Delete shop</a></p><small>The one-use link expires in 30 days.</small></div>`);
}
module.exports = { sendCode, sendEmail, sendMerchantApplication, sendBanNotice, sendMerchantDecision, sendMerchantDeleteAction };
