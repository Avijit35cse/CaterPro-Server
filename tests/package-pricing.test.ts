import assert from "node:assert/strict";
import test from "node:test";
import { Decimal128, Int32, ObjectId } from "mongodb";
import type { StoredBookingDocument } from "../src/modules/bookings/booking.types.js";
import { toPublicPackageDetailDto } from "../src/modules/packages/catalog.dto.js";
import type { StoredPackageDocument } from "../src/modules/packages/package.types.js";
import { toBookingDto, toPackageDto } from "../src/modules/shared/dto.js";

const NOW = new Date("2026-12-28T00:00:00.000Z");
const PACKAGE_ID = new ObjectId("0123456789abcdef01234567");
const MENU_ITEM_ID = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
const MANAGER_ID = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");
const CATEGORY_ID = new ObjectId("cccccccccccccccccccccccc");
const CUSTOMER_ID = new ObjectId("dddddddddddddddddddddddd");

const PACKAGE = {
  _id: PACKAGE_ID,
  managerId: MANAGER_ID,
  categoryId: CATEGORY_ID,
  name: "Wedding Signature Feast",
  shortDescription: "A celebratory spread for large gatherings.",
  description: "Full package description.",
  images: ["/images/bangladeshi-wedding-feast.webp"],
  pricePerPerson: Decimal128.fromString("850"),
  minimumGuestCount: new Int32(100),
  menuItems: [
    {
      menuItemId: MENU_ITEM_ID,
      name: "Kacchi Biryani",
      description: "Aromatic mutton rice",
      foodCategory: "Main Course",
      price: Decimal128.fromString("320.50"),
    },
    {
      menuItemId: new ObjectId("eeeeeeeeeeeeeeeeeeeeeeee"),
      name: "Borhani",
      foodCategory: "Beverage",
    },
  ],
  createdAt: NOW,
  updatedAt: NOW,
} as unknown as StoredPackageDocument;

test("package DTOs expose informational item prices separately from the fixed package price", () => {
  const publicDetail = toPublicPackageDetailDto(PACKAGE, "Wedding", null);
  assert.equal(publicDetail.pricePerPerson, "850");
  assert.equal(publicDetail.menuItems[0]?.price, "320.50");
  assert.equal(publicDetail.menuItems[1]?.price, undefined);

  const packageDto = toPackageDto(PACKAGE);
  assert.equal(packageDto.pricePerPerson, "850");
  assert.equal(packageDto.menuItems[0]?.price, "320.50");
  assert.equal(packageDto.menuItems[1]?.price, undefined);
});

test("booking DTO preserves the package price snapshot and informational item price snapshot", () => {
  const booking = {
    _id: new ObjectId("ffffffffffffffffffffffff"),
    bookingReference: "CP-20261228-ABCDEF",
    customerId: CUSTOMER_ID,
    managerId: MANAGER_ID,
    packageId: PACKAGE_ID,
    pricingSnapshot: {
      pricePerPerson: Decimal128.fromString("850"),
      guestCount: new Int32(120),
      totalAmount: Decimal128.fromString("102000.00"),
      currency: "BDT",
      calculatedAt: NOW,
    },
    event: {
      eventDate: NOW,
      eventType: "Wedding reception",
      location: "Dhaka",
    },
    bookingStatus: "Confirmed",
    eventProgress: "Completed",
    bookingPaymentOutcome: "Awaiting Payment",
    packageSnapshot: {
      packageName: "Wedding Signature Feast",
      menuItems: [
        {
          menuItemId: MENU_ITEM_ID,
          name: "Kacchi Biryani",
          description: "Aromatic mutton rice",
          foodCategory: "Main Course",
          price: Decimal128.fromString("320.50"),
        },
      ],
    },
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as StoredBookingDocument;

  const dto = toBookingDto(booking);
  assert.equal(dto.pricingSnapshot.pricePerPerson, "850");
  assert.equal(dto.pricingSnapshot.totalAmount, "102000.00");
  assert.equal(dto.packageSnapshot.menuItems[0]?.price, "320.50");
});
