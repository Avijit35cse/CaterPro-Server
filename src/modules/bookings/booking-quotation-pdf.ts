import type { Decimal128 } from "mongodb";
import type { StoredBookingDocument } from "./booking.types.js";
import { normalizeCaterManagerBusinessName } from "../packages/catalog.dto.js";

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN = 48;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;

type Rgb = readonly [number, number, number];

const BRAND_DARK: Rgb = [0.267, 0.18, 0.075];
const BRAND_GOLD: Rgb = [0.953, 0.682, 0.345];
const TEXT_MUTED: Rgb = [0.404, 0.353, 0.29];
const TEXT_DARK: Rgb = [0.1, 0.1, 0.1];
const WHITE: Rgb = [1, 1, 1];

interface PdfPage {
  readonly commands: string[];
}

interface PdfDocumentPage {
  readonly content: Buffer;
}

function normalizePdfText(value: string): string {
  return value
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2022/g, "-")
    .replace(/\u00a0/g, " ")
    .replace(/[^\x20-\x7e\xa0-\xff]/g, "?");
}

function escapePdfString(value: string): string {
  return normalizePdfText(value)
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

function colorCommand(rgb: Rgb, stroke = false): string {
  const command = stroke ? "RG" : "rg";
  return `${rgb[0].toFixed(3)} ${rgb[1].toFixed(3)} ${rgb[2].toFixed(3)} ${command}`;
}

function approximateGlyphWidth(char: string): number {
  if (char === " ") return 0.28;
  if ("ilI.,:;!|'".includes(char)) return 0.28;
  if ("mwMW@".includes(char)) return 0.86;
  if (/[A-Z]/.test(char)) return 0.66;
  if (/[0-9]/.test(char)) return 0.56;
  return 0.52;
}

function textWidth(text: string, fontSize: number): number {
  return [...text].reduce((sum, char) => sum + approximateGlyphWidth(char), 0) * fontSize;
}

function wrapText(text: string, maxWidth: number, fontSize: number): string[] {
  const lines: string[] = [];
  const paragraphs = normalizePdfText(text).split(/\r?\n/);

  for (const paragraph of paragraphs) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push("");
      continue;
    }

    let current = "";
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (textWidth(candidate, fontSize) <= maxWidth) {
        current = candidate;
        continue;
      }
      if (current) lines.push(current);
      if (textWidth(word, fontSize) <= maxWidth) {
        current = word;
        continue;
      }

      let broken = "";
      for (const char of word) {
        if (textWidth(`${broken}${char}`, fontSize) > maxWidth && broken) {
          lines.push(broken);
          broken = char;
        } else {
          broken += char;
        }
      }
      current = broken;
    }
    if (current) lines.push(current);
  }

  return lines.length > 0 ? lines : [""];
}

function formatMoney(value: Decimal128): string {
  const raw = value.toString();
  const negative = raw.startsWith("-");
  const unsigned = negative ? raw.slice(1) : raw;
  const [whole = "0", fraction = ""] = unsigned.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const decimals = fraction ? `.${fraction}` : "";
  return `${negative ? "-" : ""}BDT ${grouped}${decimals}`;
}

function formatDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function formatDateTime(value: Date): string {
  return value.toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

class QuotationLayout {
  readonly pages: PdfPage[] = [];
  private page!: PdfPage;
  private y = PAGE_HEIGHT - MARGIN;

  constructor() {
    this.addPage();
    this.drawBrandHeader();
  }

  get cursorY(): number {
    return this.y;
  }

  private addPage(): void {
    this.page = { commands: [] };
    this.pages.push(this.page);
    this.y = PAGE_HEIGHT - MARGIN;
  }

  private drawText(
    text: string,
    x: number,
    y: number,
    fontSize: number,
    font: "F1" | "F2",
    color: Rgb,
  ): void {
    this.page.commands.push(
      colorCommand(color),
      "BT",
      `/${font} ${fontSize} Tf`,
      `1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm`,
      `(${escapePdfString(text)}) Tj`,
      "ET",
    );
  }

  private drawRect(x: number, y: number, width: number, height: number, color: Rgb): void {
    this.page.commands.push(colorCommand(color), `${x} ${y} ${width} ${height} re f`);
  }

  private drawLine(x1: number, y: number, x2: number, color: Rgb, lineWidth = 0.7): void {
    this.page.commands.push(
      colorCommand(color, true),
      `${lineWidth} w`,
      `${x1.toFixed(2)} ${y.toFixed(2)} m ${x2.toFixed(2)} ${y.toFixed(2)} l S`,
    );
  }

  private ensureSpace(requiredHeight: number): void {
    if (this.y - requiredHeight < MARGIN + 20) {
      this.addPage();
      this.drawText(
        "CaterPro Catering Quotation (continued)",
        MARGIN,
        PAGE_HEIGHT - MARGIN,
        9,
        "F2",
        TEXT_MUTED,
      );
      this.drawLine(MARGIN, PAGE_HEIGHT - MARGIN - 8, PAGE_WIDTH - MARGIN, BRAND_GOLD);
      this.y = PAGE_HEIGHT - MARGIN - 28;
    }
  }

  private drawBrandHeader(): void {
    this.drawRect(0, PAGE_HEIGHT - 108, PAGE_WIDTH, 108, BRAND_DARK);
    this.drawRect(0, PAGE_HEIGHT - 112, PAGE_WIDTH, 4, BRAND_GOLD);
    this.drawText("CaterPro", MARGIN, PAGE_HEIGHT - 52, 27, "F2", WHITE);
    this.drawText("CATERING QUOTATION", MARGIN, PAGE_HEIGHT - 76, 10, "F2", BRAND_GOLD);
    this.drawText(
      "Confirmed booking document",
      PAGE_WIDTH - MARGIN - textWidth("Confirmed booking document", 9),
      PAGE_HEIGHT - 76,
      9,
      "F1",
      WHITE,
    );
    this.y = PAGE_HEIGHT - 140;
  }

  title(title: string, subtitle: string): void {
    this.drawText(title, MARGIN, this.y, 22, "F2", BRAND_DARK);
    this.y -= 24;
    this.drawText(subtitle, MARGIN, this.y, 10, "F1", TEXT_MUTED);
    this.y -= 28;
  }

  section(title: string): void {
    this.ensureSpace(30);
    this.drawText(title.toUpperCase(), MARGIN, this.y, 9, "F2", BRAND_DARK);
    this.y -= 8;
    this.drawLine(MARGIN, this.y, PAGE_WIDTH - MARGIN, BRAND_GOLD, 1.2);
    this.y -= 18;
  }

  field(label: string, value: string): void {
    this.ensureSpace(32);
    this.drawText(label.toUpperCase(), MARGIN, this.y, 7.5, "F2", TEXT_MUTED);
    this.y -= 13;
    const lines = wrapText(value || "Not provided", CONTENT_WIDTH, 10.5);
    for (const line of lines) {
      this.ensureSpace(16);
      this.drawText(line, MARGIN, this.y, 10.5, "F1", TEXT_DARK);
      this.y -= 14;
    }
    this.y -= 5;
  }

  twoFields(
    leftLabel: string,
    leftValue: string,
    rightLabel: string,
    rightValue: string,
  ): void {
    this.ensureSpace(40);
    const leftWidth = CONTENT_WIDTH / 2 - 12;
    const rightX = MARGIN + CONTENT_WIDTH / 2 + 12;
    this.drawText(leftLabel.toUpperCase(), MARGIN, this.y, 7.5, "F2", TEXT_MUTED);
    this.drawText(rightLabel.toUpperCase(), rightX, this.y, 7.5, "F2", TEXT_MUTED);
    this.y -= 13;

    const leftLines = wrapText(leftValue || "Not provided", leftWidth, 10.5);
    const rightLines = wrapText(rightValue || "Not provided", leftWidth, 10.5);
    const rows = Math.max(leftLines.length, rightLines.length);
    for (let index = 0; index < rows; index += 1) {
      this.ensureSpace(16);
      if (leftLines[index]) {
        this.drawText(leftLines[index]!, MARGIN, this.y, 10.5, "F1", TEXT_DARK);
      }
      if (rightLines[index]) {
        this.drawText(rightLines[index]!, rightX, this.y, 10.5, "F1", TEXT_DARK);
      }
      this.y -= 14;
    }
    this.y -= 5;
  }

  note(text: string): void {
    const lines = wrapText(text, CONTENT_WIDTH, 9);
    this.ensureSpace(lines.length * 12 + 12);
    this.drawRect(MARGIN, this.y - lines.length * 12 - 4, CONTENT_WIDTH, lines.length * 12 + 12, [0.96, 0.94, 0.89]);
    let y = this.y - 12;
    for (const line of lines) {
      this.drawText(line, MARGIN + 10, y, 9, "F1", TEXT_MUTED);
      y -= 12;
    }
    this.y = y - 10;
  }

  finish(generatedAt: Date): Buffer {
    this.pages.forEach((page, index) => {
      page.commands.push(
        colorCommand(TEXT_MUTED, true),
        "0.5 w",
        `${MARGIN} 36 m ${PAGE_WIDTH - MARGIN} 36 l S`,
      );
      this.drawFooterText(
        page,
        `Generated ${formatDateTime(generatedAt)}`,
        MARGIN,
        25,
        8,
        "F1",
        TEXT_MUTED,
      );
      this.drawFooterText(
        page,
        `Page ${index + 1} of ${this.pages.length}`,
        PAGE_WIDTH - MARGIN - textWidth(`Page ${index + 1} of ${this.pages.length}`, 8),
        25,
        8,
        "F1",
        TEXT_MUTED,
      );
    });

    const documents: PdfDocumentPage[] = this.pages.map((page) => ({
      content: Buffer.from(page.commands.join("\n"), "latin1"),
    }));
    return buildPdf(documents, generatedAt);
  }

  private drawFooterText(
    page: PdfPage,
    text: string,
    x: number,
    y: number,
    fontSize: number,
    font: "F1" | "F2",
    color: Rgb,
  ): void {
    page.commands.push(
      colorCommand(color),
      "BT",
      `/${font} ${fontSize} Tf`,
      `1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm`,
      `(${escapePdfString(text)}) Tj`,
      "ET",
    );
  }
}

function buildPdf(pages: readonly PdfDocumentPage[], generatedAt: Date): Buffer {
  const fontRegularId = 3;
  const fontBoldId = 4;
  const infoId = 5;
  const firstPageId = 6;
  const pageObjectIds = pages.map((_, index) => firstPageId + index * 2);
  const contentObjectIds = pageObjectIds.map((id) => id + 1);
  const objectCount = 5 + pages.length * 2;

  const objects = new Map<number, Buffer>();
  const pdfString = (value: string) =>
    `(${escapePdfString(value)})`;

  objects.set(
    1,
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1"),
  );
  objects.set(
    2,
    Buffer.from(
      `<< /Type /Pages /Count ${pages.length} /Kids [${pageObjectIds
        .map((id) => `${id} 0 R`)
        .join(" ")}] >>`,
      "latin1",
    ),
  );
  objects.set(
    fontRegularId,
    Buffer.from(
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
      "latin1",
    ),
  );
  objects.set(
    fontBoldId,
    Buffer.from(
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
      "latin1",
    ),
  );
  objects.set(
    infoId,
    Buffer.from(
      `<< /Title ${pdfString("CaterPro Catering Quotation")} /Author ${pdfString(
        "CaterPro",
      )} /Producer ${pdfString("CaterPro Server")} /CreationDate ${pdfString(
        `D:${generatedAt.toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`,
      )} >>`,
      "latin1",
    ),
  );

  pages.forEach((page, index) => {
    const pageId = pageObjectIds[index]!;
    const contentId = contentObjectIds[index]!;
    objects.set(
      pageId,
      Buffer.from(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] ` +
          `/Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> ` +
          `/Contents ${contentId} 0 R >>`,
        "latin1",
      ),
    );
    const contentHeader = Buffer.from(
      `<< /Length ${page.content.length} >>\nstream\n`,
      "latin1",
    );
    const contentFooter = Buffer.from("\nendstream", "latin1");
    objects.set(contentId, Buffer.concat([contentHeader, page.content, contentFooter]));
  });

  const chunks: Buffer[] = [];
  const offsets = new Array<number>(objectCount + 1).fill(0);
  const append = (value: Buffer | string) => {
    const buffer = typeof value === "string" ? Buffer.from(value, "latin1") : value;
    chunks.push(buffer);
    return buffer.length;
  };

  let byteOffset = 0;
  byteOffset += append("%PDF-1.4\n%");
  byteOffset += append(Buffer.from([0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  for (let id = 1; id <= objectCount; id += 1) {
    offsets[id] = byteOffset;
    byteOffset += append(`${id} 0 obj\n`);
    const object = objects.get(id);
    if (!object) throw new Error(`Missing PDF object ${id}.`);
    byteOffset += append(object);
    byteOffset += append("\nendobj\n");
  }

  const xrefOffset = byteOffset;
  byteOffset += append(`xref\n0 ${objectCount + 1}\n`);
  byteOffset += append("0000000000 65535 f \n");
  for (let id = 1; id <= objectCount; id += 1) {
    byteOffset += append(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
  }
  byteOffset += append(
    `trailer\n<< /Size ${objectCount + 1} /Root 1 0 R /Info ${infoId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );

  return Buffer.concat(chunks, byteOffset);
}

/**
 * Builds a branded quotation PDF from an existing Confirmed booking only.
 * All pricing values come directly from the immutable booking snapshot.
 */
export function createBookingQuotationPdf(
  booking: StoredBookingDocument,
  generatedAt: Date = new Date(),
): Buffer {
  if (booking.bookingStatus !== "Confirmed") {
    throw new Error("Only Confirmed bookings can generate quotation PDFs.");
  }

  const business = booking.packageSnapshot.managerBusiness;
  const businessName =
    business?.businessName !== undefined
      ? normalizeCaterManagerBusinessName(business.businessName)
      : undefined;
  const layout = new QuotationLayout();

  layout.title(
    "Catering Quotation",
    `Booking ${booking.bookingReference}  |  Status: ${booking.bookingStatus}`,
  );

  layout.section("Customer and Booking");
  layout.twoFields(
    "Customer",
    booking.customerSnapshot?.name ?? "Customer",
    "Booking reference",
    booking.bookingReference,
  );
  layout.twoFields(
    "Event date",
    formatDate(booking.event.eventDate),
    "Event type",
    booking.event.eventType,
  );
  layout.field("Event location", booking.event.location);
  layout.field(
    "Special requirements",
    booking.event.specialRequirements ?? "None provided",
  );

  layout.section("Package and Pricing");
  layout.twoFields(
    "Package",
    booking.packageSnapshot.packageName,
    "Category",
    booking.packageSnapshot.categoryName ?? "Not listed",
  );
  if (booking.packageSnapshot.description) {
    layout.field("Package description", booking.packageSnapshot.description);
  }
  layout.twoFields(
    "Price per person",
    formatMoney(booking.pricingSnapshot.pricePerPerson),
    "Guest count",
    String(Number(booking.pricingSnapshot.guestCount)),
  );
  layout.twoFields(
    "Calculated total",
    formatMoney(booking.pricingSnapshot.totalAmount),
    "Currency",
    booking.pricingSnapshot.currency,
  );
  layout.field(
    "Price snapshot date",
    formatDateTime(booking.pricingSnapshot.calculatedAt),
  );

  layout.section("Catering Business");
  layout.field(
    "Business name",
    businessName ?? "Catering business",
  );
  if (business?.contactNumber) {
    layout.field("Contact number", business.contactNumber);
  }
  if (business?.address) {
    layout.field("Business address", business.address);
  }
  if (business?.description) {
    layout.field("Business description", business.description);
  }

  layout.section("Document Dates");
  layout.twoFields(
    "Booking submitted",
    formatDateTime(booking.createdAt),
    "Booking last updated",
    formatDateTime(booking.updatedAt),
  );
  layout.note(
    "This quotation is generated from an approved/confirmed fixed-price booking snapshot. " +
      "It does not introduce negotiation, custom pricing, advance payment, or partial payment. " +
      "All monetary values are derived from trusted server-side booking data.",
  );

  return layout.finish(generatedAt);
}
