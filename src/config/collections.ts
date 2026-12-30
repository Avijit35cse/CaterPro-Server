export const COLLECTIONS = {
  users: "users",
  managerAccessRequests: "managerAccessRequests",
  categories: "categories",
  packages: "packages",
  bookings: "bookings",
  bookingIssues: "bookingIssues",
  contactMessages: "contactMessages",
  wishlistItems: "wishlistItems",
  paymentAttempts: "paymentAttempts",
  stripeWebhookEvents: "stripeWebhookEvents",
  reviews: "reviews",
  testimonials: "testimonials",
  notifications: "notifications",
  emailDeliveries: "emailDeliveries",
} as const;

export type ApplicationCollectionName =
  (typeof COLLECTIONS)[keyof typeof COLLECTIONS];
