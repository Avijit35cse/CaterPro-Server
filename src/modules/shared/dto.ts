import { Int32, type Decimal128, type ObjectId } from "mongodb";
import { objectIdToHexString } from "../../data/bson-mappers.js";
import type {
  PendingSerializedMoney,
  IsoUtcDateString,
  EntityIdString,
} from "../../types/domain.js";
import type {
  StoredUserDocument,
  UserDto,
  ManagerBusinessProfileDto,
  UserProfileDto,
} from "../users/user.types.js";
import type {
  StoredCategoryDocument,
  CategoryDto,
  PublicCategoryDto,
} from "../packages/category.types.js";
import type {
  StoredPackageDocument,
  PackageDto,
  PackageMenuItemDto,
} from "../packages/package.types.js";
import {
  resolvePackageAvailability,
  resolvePackageVisibility,
} from "../packages/package-policy.js";
import type {
  StoredBookingDocument,
  BookingDto,
  BookingPricingSnapshotDto,
  BookingEventDto,
  BookingPackageSnapshotDto,
  BookingCustomerSnapshotDto,
  BookingVerifiedPaymentDto,
  BookingStatusHistoryEntryDto,
  EventProgressHistoryEntryDto,
} from "../bookings/booking.types.js";
import type {
  AdminPaymentAttemptDto,
  StoredPaymentAttemptDocument,
  PaymentAttemptDto,
  PaymentVerificationDto,
} from "../payments/payment-attempt.types.js";
import type {
  StoredNotificationDocument,
  NotificationDto,
  NotificationContextDto,
} from "../notifications/notification.types.js";
import type {
  StoredManagerAccessRequestDocument,
  ManagerAccessRequestDto,
  ManagerAccessRequestReviewDto,
} from "../users/manager-access-request.types.js";
import type { StoredReviewDocument, ReviewDto, ReviewRating } from "../reviews/review.types.js";
import {
  TESTIMONIAL_ATTRIBUTION,
  type AdminReviewDto,
  type AdminReviewPublicationDto,
  type PublicTestimonialDto,
  type StoredTestimonialPublicationDocument,
  type TestimonialPublicationDto,
} from "../testimonials/testimonial.types.js";
import type {
  StoredBookingIssueDocument,
  BookingIssueDto,
  BookingIssueBookingSummaryDto,
  BookingIssueAdminNoteDto,
  BookingIssueCreatedDto,
  BookingIssueStatusHistoryEntryDto,
} from "../booking-issues/booking-issue.types.js";

export function moneyToString(value: Decimal128): PendingSerializedMoney {
  return value.toString();
}

export function isoDate(value: Date): IsoUtcDateString {
  return value.toISOString();
}

export function hex(value: ObjectId): EntityIdString {
  return objectIdToHexString(value);
}

export function toUserDto(user: StoredUserDocument): UserDto {
  const profile: UserProfileDto | undefined = user.profile
    ? {
        ...(user.profile.contactNumber !== undefined
          ? { contactNumber: user.profile.contactNumber }
          : {}),
        ...(user.profile.address !== undefined ? { address: user.profile.address } : {}),
        ...(user.profile.imageUrl !== undefined ? { imageUrl: user.profile.imageUrl } : {}),
      }
    : undefined;

  const businessProfile: ManagerBusinessProfileDto | undefined = user.businessProfile
    ? {
        ...(user.businessProfile.businessName !== undefined
          ? { businessName: user.businessProfile.businessName }
          : {}),
        ...(user.businessProfile.description !== undefined
          ? { description: user.businessProfile.description }
          : {}),
        ...(user.businessProfile.contactNumber !== undefined
          ? { contactNumber: user.businessProfile.contactNumber }
          : {}),
        ...(user.businessProfile.address !== undefined
          ? { address: user.businessProfile.address }
          : {}),
        ...(user.businessProfile.imageUrl !== undefined
          ? { imageUrl: user.businessProfile.imageUrl }
          : {}),
      }
    : undefined;

  return {
    id: hex(user._id),
    email: user.email,
    name: user.name,
    role: user.role,
    ...(profile ? { profile } : {}),
    ...(businessProfile ? { businessProfile } : {}),
    createdAt: isoDate(user.createdAt),
    updatedAt: isoDate(user.updatedAt),
  };
}

export function toPublicCategoryDto(category: StoredCategoryDocument): PublicCategoryDto {
  return {
    id: hex(category._id),
    name: category.name,
    ...(category.description !== undefined ? { description: category.description } : {}),
    ...(category.imageOrIcon !== undefined ? { imageOrIcon: category.imageOrIcon } : {}),
  };
}

export function toCategoryDto(category: StoredCategoryDocument): CategoryDto {
  return {
    ...toPublicCategoryDto(category),
    createdAt: isoDate(category.createdAt),
    updatedAt: isoDate(category.updatedAt),
  };
}

export function toPackageDto(pkg: StoredPackageDocument): PackageDto {
  const menuItems: readonly PackageMenuItemDto[] = pkg.menuItems.map((item) => ({
    menuItemId: hex(item.menuItemId),
    name: item.name,
    ...(item.description !== undefined ? { description: item.description } : {}),
    foodCategory: item.foodCategory,
    ...(item.imageUrl !== undefined ? { imageUrl: item.imageUrl } : {}),
    ...(item.price !== undefined ? { price: moneyToString(item.price) } : {}),
  }));

  return {
    id: hex(pkg._id),
    managerId: hex(pkg.managerId),
    categoryId: hex(pkg.categoryId),
    name: pkg.name,
    shortDescription: pkg.shortDescription,
    description: pkg.description,
    images: [...pkg.images],
    pricePerPerson: moneyToString(pkg.pricePerPerson),
    minimumGuestCount: Number(pkg.minimumGuestCount),
    menuItems,
    ...(pkg.additionalInformation !== undefined
      ? { additionalInformation: pkg.additionalInformation }
      : {}),
    ...(pkg.isFeatured !== undefined ? { isFeatured: pkg.isFeatured } : {}),
    availabilityStatus: resolvePackageAvailability(pkg),
    visibility: resolvePackageVisibility(pkg),
    createdAt: isoDate(pkg.createdAt),
    updatedAt: isoDate(pkg.updatedAt),
  };
}

export function toBookingDto(booking: StoredBookingDocument): BookingDto {
  const pricingSnapshot: BookingPricingSnapshotDto = {
    pricePerPerson: moneyToString(booking.pricingSnapshot.pricePerPerson),
    guestCount: Number(booking.pricingSnapshot.guestCount),
    totalAmount: moneyToString(booking.pricingSnapshot.totalAmount),
    currency: booking.pricingSnapshot.currency,
    calculatedAt: isoDate(booking.pricingSnapshot.calculatedAt),
  };

  const event: BookingEventDto = {
    eventDate: isoDate(booking.event.eventDate),
    eventType: booking.event.eventType,
    location: booking.event.location,
    ...(booking.event.specialRequirements !== undefined
      ? { specialRequirements: booking.event.specialRequirements }
      : {}),
  };

  const packageSnapshot: BookingPackageSnapshotDto = {
    packageName: booking.packageSnapshot.packageName,
    ...(booking.packageSnapshot.description !== undefined
      ? { description: booking.packageSnapshot.description }
      : {}),
    ...(booking.packageSnapshot.categoryName !== undefined
      ? { categoryName: booking.packageSnapshot.categoryName }
      : {}),
    menuItems: booking.packageSnapshot.menuItems.map((item) => ({
      menuItemId: hex(item.menuItemId),
      name: item.name,
      ...(item.description !== undefined ? { description: item.description } : {}),
      foodCategory: item.foodCategory,
      ...(item.imageUrl !== undefined ? { imageUrl: item.imageUrl } : {}),
      ...(item.price !== undefined ? { price: moneyToString(item.price) } : {}),
    })),
    ...(booking.packageSnapshot.managerBusiness
      ? { managerBusiness: { ...booking.packageSnapshot.managerBusiness } }
      : {}),
  };

  const customerSnapshot: BookingCustomerSnapshotDto | undefined =
    booking.customerSnapshot ? { ...booking.customerSnapshot } : undefined;

  const verifiedPayment: BookingVerifiedPaymentDto | undefined = booking.verifiedPayment
    ? {
        paymentAttemptId: hex(booking.verifiedPayment.paymentAttemptId),
        amount: moneyToString(booking.verifiedPayment.amount),
        verifiedAt: isoDate(booking.verifiedPayment.verifiedAt),
      }
    : undefined;

  const bookingStatusHistory: readonly BookingStatusHistoryEntryDto[] | undefined =
    booking.bookingStatusHistory?.map((entry) => ({
      from: entry.from,
      to: entry.to,
      changedAt: isoDate(entry.changedAt),
      changedBy: hex(entry.changedBy),
    }));

  const eventProgressHistory: readonly EventProgressHistoryEntryDto[] | undefined =
    booking.eventProgressHistory?.map((entry) => ({
      from: entry.from,
      to: entry.to,
      changedAt: isoDate(entry.changedAt),
      changedBy: hex(entry.changedBy),
    }));

  return {
    id: hex(booking._id),
    bookingReference: booking.bookingReference,
    customerId: hex(booking.customerId),
    managerId: hex(booking.managerId),
    packageId: hex(booking.packageId),
    pricingSnapshot,
    event,
    bookingStatus: booking.bookingStatus,
    eventProgress: booking.eventProgress,
    bookingPaymentOutcome: booking.bookingPaymentOutcome,
    ...(verifiedPayment ? { verifiedPayment } : {}),
    packageSnapshot,
    ...(customerSnapshot ? { customerSnapshot } : {}),
    ...(bookingStatusHistory ? { bookingStatusHistory } : {}),
    ...(eventProgressHistory ? { eventProgressHistory } : {}),
    createdAt: isoDate(booking.createdAt),
    updatedAt: isoDate(booking.updatedAt),
  };
}

export function toBookingIssueCreatedDto(
  issue: StoredBookingIssueDocument,
): BookingIssueCreatedDto {
  return {
    id: hex(issue._id),
    bookingId: hex(issue.bookingId),
    description: issue.description,
    createdAt: isoDate(issue.createdAt),
  };
}

export function toBookingIssueDto(
  issue: StoredBookingIssueDocument,
  booking?: StoredBookingDocument,
): BookingIssueDto {
  const adminNotes: readonly BookingIssueAdminNoteDto[] = (issue.adminNotes ?? []).map((entry) => ({
    note: entry.note,
    recordedBy: hex(entry.recordedBy),
    recordedAt: isoDate(entry.recordedAt),
  }));
  const status = issue.status ?? "Open";
  const statusHistory: readonly BookingIssueStatusHistoryEntryDto[] =
    (issue.statusHistory ?? []).map((entry) => ({
      from: entry.from,
      to: entry.to,
      changedBy: hex(entry.changedBy),
      changedAt: isoDate(entry.changedAt),
    }));

  const bookingSummary: BookingIssueBookingSummaryDto | undefined = booking
    ? {
        id: hex(booking._id),
        bookingReference: booking.bookingReference,
        ...(booking.customerSnapshot?.name !== undefined
          ? { customerName: booking.customerSnapshot.name }
          : {}),
        packageName: booking.packageSnapshot.packageName,
        eventDate: isoDate(booking.event.eventDate),
        bookingStatus: booking.bookingStatus,
        eventProgress: booking.eventProgress,
        bookingPaymentOutcome: booking.bookingPaymentOutcome,
      }
    : undefined;

  return {
    id: hex(issue._id),
    bookingId: hex(issue.bookingId),
    customerId: hex(issue.customerId),
    description: issue.description,
    status,
    ...(issue.resolvedAt !== undefined ? { resolvedAt: isoDate(issue.resolvedAt) } : {}),
    ...(issue.resolvedBy !== undefined ? { resolvedBy: hex(issue.resolvedBy) } : {}),
    statusHistory,
    adminNotes,
    ...(bookingSummary ? { booking: bookingSummary } : {}),
    createdAt: isoDate(issue.createdAt),
    updatedAt: isoDate(issue.updatedAt),
  };
}

export function toPaymentAttemptDto(attempt: StoredPaymentAttemptDocument): PaymentAttemptDto {
  const verification: PaymentVerificationDto | undefined = attempt.verification
    ? {
        ...(attempt.verification.verifiedByBackend !== undefined
          ? { verifiedByBackend: attempt.verification.verifiedByBackend }
          : {}),
        ...(attempt.verification.verifiedAmount !== undefined
          ? { verifiedAmount: moneyToString(attempt.verification.verifiedAmount) }
          : {}),
        ...(attempt.verification.bookingReferenceChecked !== undefined
          ? { bookingReferenceChecked: attempt.verification.bookingReferenceChecked }
          : {}),
        ...(attempt.verification.internalIdMatched !== undefined
          ? { internalIdMatched: attempt.verification.internalIdMatched }
          : {}),
      }
    : undefined;

  return {
    id: hex(attempt._id),
    internalTransactionId: attempt.internalTransactionId,
    bookingId: hex(attempt.bookingId),
    customerId: hex(attempt.customerId),
    managerId: hex(attempt.managerId),
    amount: moneyToString(attempt.amount),
    currency: attempt.currency,
    provider: attempt.provider,
    ...(attempt.providerSessionId !== undefined
      ? { providerSessionId: attempt.providerSessionId }
      : {}),
    ...(attempt.providerTransactionId !== undefined
      ? { providerTransactionId: attempt.providerTransactionId }
      : {}),
    ...(attempt.paymentMethod !== undefined ? { paymentMethod: attempt.paymentMethod } : {}),
    attemptStatus: attempt.attemptStatus,
    initiatedAt: isoDate(attempt.initiatedAt),
    ...(attempt.verifiedAt !== undefined ? { verifiedAt: isoDate(attempt.verifiedAt) } : {}),
    ...(attempt.failedAt !== undefined ? { failedAt: isoDate(attempt.failedAt) } : {}),
    ...(verification ? { verification } : {}),
    createdAt: isoDate(attempt.createdAt),
    updatedAt: isoDate(attempt.updatedAt),
  };
}

/**
 * Admin-only transaction DTO. Customer identity is limited to name and email
 * already visible to Admins in user management; provider payloads and secrets
 * are never added.
 */
export function toAdminPaymentAttemptDto(
  attempt: StoredPaymentAttemptDocument,
  customer?: Pick<StoredUserDocument, "_id" | "name" | "email"> | null,
): AdminPaymentAttemptDto {
  return {
    ...toPaymentAttemptDto(attempt),
    ...(customer
      ? {
          customer: {
            id: hex(customer._id),
            name: customer.name,
            email: customer.email,
          },
        }
      : {}),
  };
}

export function toNotificationDto(notification: StoredNotificationDocument): NotificationDto {
  const context: NotificationContextDto | undefined = notification.context
    ? {
        ...(notification.context.bookingId
          ? { bookingId: hex(notification.context.bookingId) }
          : {}),
        ...(notification.context.paymentAttemptId
          ? { paymentAttemptId: hex(notification.context.paymentAttemptId) }
          : {}),
      }
    : undefined;

  return {
    id: hex(notification._id),
    customerId: hex(notification.customerId),
    eventType: notification.eventType,
    message: notification.message,
    readState: notification.readState,
    ...(notification.readAt !== undefined ? { readAt: isoDate(notification.readAt) } : {}),
    ...(context ? { context } : {}),
    createdAt: isoDate(notification.createdAt),
    updatedAt: isoDate(notification.updatedAt),
  };
}

export function toManagerAccessRequestDto(
  request: StoredManagerAccessRequestDocument,
): ManagerAccessRequestDto {
  const review: ManagerAccessRequestReviewDto | undefined = request.review
    ? {
        decidedBy: hex(request.review.decidedBy),
        decidedAt: isoDate(request.review.decidedAt),
        ...(request.review.note !== undefined ? { note: request.review.note } : {}),
      }
    : undefined;

  return {
    id: hex(request._id),
    userId: hex(request.userId),
    requestedRole: request.requestedRole,
    status: request.status,
    submittedAt: isoDate(request.submittedAt),
    ...(review ? { review } : {}),
    createdAt: isoDate(request.createdAt),
    updatedAt: isoDate(request.updatedAt),
  };
}

export function toReviewDto(review: StoredReviewDocument): ReviewDto {
  return {
    id: hex(review._id),
    bookingId: hex(review.bookingId),
    customerId: hex(review.customerId),
    ...(review.packageId ? { packageId: hex(review.packageId) } : {}),
    ...(review.managerId ? { managerId: hex(review.managerId) } : {}),
    rating: Number(review.rating) as ReviewRating,
    ...(review.text !== undefined ? { text: review.text } : {}),
    createdAt: isoDate(review.createdAt),
    updatedAt: isoDate(review.updatedAt),
  };
}

export function toPublicTestimonialDto(
  review: StoredReviewDocument,
  publication: StoredTestimonialPublicationDocument,
): PublicTestimonialDto {
  return {
    rating: Number(review.rating) as ReviewRating,
    ...(review.text !== undefined ? { text: review.text } : {}),
    attribution: TESTIMONIAL_ATTRIBUTION,
    publishedAt: isoDate(publication.publishedAt ?? publication.createdAt),
  };
}

export function toTestimonialPublicationDto(
  publication: StoredTestimonialPublicationDocument,
): TestimonialPublicationDto {
  return {
    reviewId: hex(publication.reviewId),
    isPublished: publication.isPublished,
    ...(publication.publishedAt !== undefined
      ? { publishedAt: isoDate(publication.publishedAt) }
      : {}),
    ...(publication.unpublishedAt !== undefined
      ? { unpublishedAt: isoDate(publication.unpublishedAt) }
      : {}),
  };
}

export function toAdminReviewDto(
  review: StoredReviewDocument,
  publication?: StoredTestimonialPublicationDocument | null,
  booking?: StoredBookingDocument,
): AdminReviewDto {
  const publicationDto: AdminReviewPublicationDto = {
    isPublished: publication?.isPublished === true,
    ...(publication?.publishedAt !== undefined
      ? { publishedAt: isoDate(publication.publishedAt) }
      : {}),
    ...(publication?.unpublishedAt !== undefined
      ? { unpublishedAt: isoDate(publication.unpublishedAt) }
      : {}),
  };

  return {
    id: hex(review._id),
    rating: Number(review.rating) as ReviewRating,
    ...(review.text !== undefined ? { text: review.text } : {}),
    ...(booking ? { bookingReference: booking.bookingReference } : {}),
    ...(booking ? { packageName: booking.packageSnapshot.packageName } : {}),
    publication: publicationDto,
    createdAt: isoDate(review.createdAt),
    updatedAt: isoDate(review.updatedAt),
  };
}

/** Safely convert an aggregated Decimal128 or numeric amount into a canonical money string. */
export function aggregateMoneyToString(value: unknown): PendingSerializedMoney {
  if (value && typeof value === "object" && "toString" in value) {
    return String(value);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value.toFixed(2).replace(/\.00$/, "");
  }
  return "0";
}

export function int32Value(value: number): Int32 {
  return new Int32(value);
}
