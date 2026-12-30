import type { Decimal128 } from "mongodb";
import type { StoredBookingDocument } from "../bookings/booking.types.js";
import type { StoredPaymentAttemptDocument } from "../payments/payment-attempt.types.js";

const BRAND_DARK = "#442E13";
const BRAND_GOLD = "#F3AE58";
const BRAND_PINK = "#DE6F6F";
const SURFACE = "#F8F1E5";
const BORDER = "#DBD4C2";
const BODY = "#675A4A";

interface EmailContent {
  readonly subject: string;
  readonly heading: string;
  readonly intro: string;
  readonly rows: readonly (readonly [string, string])[];
  readonly closing: string;
}

export interface BuiltEmail {
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeSubject(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function formatMoney(value: Decimal128, currency: string): string {
  const raw = value.toString();
  const negative = raw.startsWith("-");
  const unsigned = negative ? raw.slice(1) : raw;
  const [whole = "0", fraction = ""] = unsigned.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const decimals =
    fraction.length === 0
      ? ".00"
      : fraction.length === 1
        ? `.${fraction}0`
        : `.${fraction}`;
  return `${negative ? "-" : ""}${currency} ${grouped}${decimals}`;
}

function formatUtcDate(value: Date): string {
  return `${value.toISOString().slice(0, 10)} UTC`;
}

function displayValue(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : fallback;
}

function renderRows(rows: readonly (readonly [string, string])[]): string {
  return rows
    .map(
      ([label, value]) => `
        <tr>
          <td style="padding:10px 0;border-bottom:1px solid ${BORDER};color:${BODY};font-size:13px;vertical-align:top;width:38%;">${escapeHtml(label)}</td>
          <td style="padding:10px 0;border-bottom:1px solid ${BORDER};color:${BRAND_DARK};font-size:13px;font-weight:600;vertical-align:top;">${escapeHtml(value)}</td>
        </tr>`,
    )
    .join("");
}

function renderTextRows(rows: readonly (readonly [string, string])[]): string {
  return rows.map(([label, value]) => `${label}: ${value}`).join("\n");
}

function buildEmail(content: EmailContent): BuiltEmail {
  const subject = sanitizeSubject(content.subject);
  const rowsHtml = renderRows(content.rows);
  const rowsText = renderTextRows(content.rows);

  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(subject)}</title>
  </head>
  <body style="margin:0;padding:0;background:${SURFACE};font-family:Arial,Helvetica,sans-serif;color:${BRAND_DARK};">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${SURFACE};padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid ${BORDER};border-radius:14px;overflow:hidden;">
            <tr>
              <td style="background:${BRAND_DARK};padding:24px 28px;border-bottom:4px solid ${BRAND_GOLD};">
                <p style="margin:0;font-size:26px;font-weight:700;color:#ffffff;letter-spacing:0.02em;">CaterPro</p>
                <p style="margin:6px 0 0;font-size:11px;font-weight:700;letter-spacing:0.16em;text-transform:uppercase;color:${BRAND_GOLD};">Catering booking update</p>
              </td>
            </tr>
            <tr>
              <td style="padding:28px;">
                <h1 style="margin:0 0 10px;font-size:22px;line-height:1.3;color:${BRAND_DARK};">${escapeHtml(content.heading)}</h1>
                <p style="margin:0;color:${BODY};font-size:14px;line-height:1.7;">${escapeHtml(content.intro)}</p>
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;border-collapse:collapse;">
                  ${rowsHtml}
                </table>
                <p style="margin:20px 0 0;color:${BODY};font-size:14px;line-height:1.7;">${escapeHtml(content.closing)}</p>
              </td>
            </tr>
            <tr>
              <td style="padding:18px 28px;background:${SURFACE};border-top:1px solid ${BORDER};">
                <p style="margin:0;color:${BODY};font-size:11px;line-height:1.6;">This is an automated Catering update from CaterPro. For your security, never send passwords, card numbers, or payment credentials by email.</p>
              </td>
            </tr>
          </table>
          <p style="margin:14px 0 0;color:${BRAND_PINK};font-size:10px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;">CaterPro &middot; Event planning made clearer</p>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  const text = [
    "CaterPro",
    content.heading,
    "",
    content.intro,
    "",
    rowsText,
    "",
    content.closing,
    "",
    "This is an automated Catering update from CaterPro. For your security, never send passwords, card numbers, or payment credentials by email.",
  ].join("\n");

  return { subject, html, text };
}

export function buildBookingSubmittedEmail(
  booking: StoredBookingDocument,
  customerName: string | undefined,
): BuiltEmail {
  const rows: readonly (readonly [string, string])[] = [
    ["Booking reference", booking.bookingReference],
    ["Package", booking.packageSnapshot.packageName],
    ["Event type", booking.event.eventType],
    ["Event date", formatUtcDate(booking.event.eventDate)],
    ["Location", booking.event.location],
    ["Guests", String(Number(booking.pricingSnapshot.guestCount))],
    [
      "Quotation total",
      formatMoney(
        booking.pricingSnapshot.totalAmount,
        booking.pricingSnapshot.currency,
      ),
    ],
  ];

  return buildEmail({
    subject: `Booking request received - ${booking.bookingReference}`,
    heading: "Your booking request was received",
    intro: `Hello ${displayValue(customerName, "there")}, your booking request has been submitted successfully and is awaiting a manager decision.`,
    rows,
    closing:
      "We will let you know when the catering manager reviews your request. You can also follow its status from your CaterPro dashboard.",
  });
}

export function buildPaymentSuccessfulEmail(
  booking: StoredBookingDocument,
  attempt: StoredPaymentAttemptDocument,
): BuiltEmail {
  const verifiedPayment = booking.verifiedPayment;
  const verifiedAmount = verifiedPayment?.amount ?? attempt.amount;
  const verifiedAt = verifiedPayment?.verifiedAt ?? attempt.verifiedAt;

  const rows: readonly (readonly [string, string])[] = [
    ["Booking reference", booking.bookingReference],
    ["Package", booking.packageSnapshot.packageName],
    ["Event date", formatUtcDate(booking.event.eventDate)],
    [
      "Verified amount",
      formatMoney(verifiedAmount, attempt.currency),
    ],
    ...(verifiedAt
      ? ([["Verified at", formatUtcDate(verifiedAt)]] as const)
      : []),
    ...(attempt.paymentMethod
      ? ([["Payment method", attempt.paymentMethod]] as const)
      : []),
  ];

  return buildEmail({
    subject: `Payment verified - ${booking.bookingReference}`,
    heading: "Your payment has been verified",
    intro: `Hello ${displayValue(booking.customerSnapshot?.name, "there")}, the payment for your CaterPro booking has been verified by our server and recorded successfully.`,
    rows,
    closing:
      "No further payment action is needed for this booking. You can review the booking details in your CaterPro dashboard.",
  });
}
