import assert from "node:assert/strict";
import test from "node:test";
import { Decimal128, Int32, ObjectId } from "mongodb";
import { createBookingQuotationPdf } from "../src/modules/bookings/booking-quotation-pdf.js";
import { isBookingQuotationEligible } from "../src/modules/bookings/booking-rules.js";
import type { StoredBookingDocument } from "../src/modules/bookings/booking.types.js";

const NOW = new Date("2026-12-31T09:30:00.000Z");

function booking(overrides: Partial<StoredBookingDocument> = {}): StoredBookingDocument {
  return {
    _id: new ObjectId("abababababababababababab"),
    bookingReference: "CP-20261231-ABC123",
    customerId: new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb"),
    managerId: new ObjectId("cccccccccccccccccccccccc"),
    packageId: new ObjectId("dddddddddddddddddddddddd"),
    pricingSnapshot: {
      pricePerPerson: Decimal128.fromString("850"),
      guestCount: new Int32(100),
      totalAmount: Decimal128.fromString("85000.00"),
      currency: "BDT",
      calculatedAt: NOW,
    },
    event: {
      eventDate: new Date("2027-01-15T00:00:00.000Z"),
      eventType: "Wedding Reception",
      location: "Dhaka Community Center",
      specialRequirements: "No nuts",
    },
    bookingStatus: "Confirmed",
    eventProgress: "Not Started",
    bookingPaymentOutcome: "Awaiting Payment",
    packageSnapshot: {
      packageName: "Wedding Feast",
      description: "Full-service wedding catering",
      categoryName: "Wedding",
      menuItems: [],
      managerBusiness: {
        businessName: "CaterManger",
        contactNumber: "01700000000",
        address: "Dhaka",
      },
    },
    customerSnapshot: { name: "Test Customer" },
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as StoredBookingDocument;
}

test("only Confirmed bookings are eligible for quotation PDFs", () => {
  assert.equal(isBookingQuotationEligible("Confirmed"), true);
  for (const status of ["Pending", "Rejected", "Cancelled"] as const) {
    assert.equal(isBookingQuotationEligible(status), false);
  }
  assert.throws(() => createBookingQuotationPdf(booking({ bookingStatus: "Pending" })), /Confirmed/);
});

test("quotation PDF includes trusted booking details and safe branding", () => {
  const pdf = createBookingQuotationPdf(booking(), NOW);
  const text = pdf.toString("latin1");

  assert.ok(text.startsWith("%PDF-1.4"));
  assert.ok(text.endsWith("%%EOF\n"));
  assert.match(text, /Wedding Feast/);
  assert.match(text, /Test Customer/);
  assert.match(text, /CP-20261231-ABC123/);
  assert.match(text, /BDT 85,000\.00/);
  assert.match(text, /Wedding Reception/);
  assert.match(text, /CaterPro CaterManager/);
  assert.match(text, /approved\/confirmed fixed-price booking snapshot/);
});
