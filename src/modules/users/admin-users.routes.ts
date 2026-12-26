import { Router } from "express";
import type { MongoFilter } from "../../data/mongo-types.js";
import { withMongoTransaction } from "../../data/transaction.js";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { requireRole } from "../../middlewares/authorize.middleware.js";
import type { ApiErrorDetail } from "../../types/api.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/http.js";
import { countBookings, listBookings } from "../bookings/booking.repository.js";
import { listPackages } from "../packages/package.repository.js";
import { toBookingDto, toManagerAccessRequestDto, toPackageDto, toUserDto } from "../shared/dto.js";
import {
  assertAllowedQueryKeys,
  buildPaginationMeta,
  escapeRegex,
  getTrustedUserId,
  parseBoolean,
  parseEnumValue,
  parseIsoDate,
  parseObjectIdParam,
  parsePaginationQuery,
  parseString,
  throwIfInvalid,
} from "../shared/validation.js";
import {
  assertManagerApprovalEligible,
  assertNotSelfManagerAccessDecision,
  assertNotSelfRoleChange,
  managerAccessApprovalRole,
  parseAdminRoleChangeInput,
  parseManagerAccessDecisionInput,
  parseManagerActivationInput,
} from "./admin-user-rules.js";
import {
  countManagerAccessRequests,
  decidePendingManagerAccessRequestById,
  findManagerAccessRequestById,
  listManagerAccessRequests,
} from "./manager-access-request.repository.js";
import {
  MANAGER_ACCESS_REQUEST_STATUSES,
  type ManagerAccessRequestDocument,
} from "./manager-access-request.types.js";
import {
  countUsers,
  findUserById,
  listUsers,
  setManagerActiveById,
  setRoleById,
} from "./user.repository.js";
import type { UserDocument } from "./user.types.js";

export const adminUsersRouter = Router();
export const adminAccessRequestsRouter = Router();

function userNameSearch(search: string | undefined): MongoFilter<UserDocument> {
  if (!search) return {};
  const pattern = escapeRegex(search);
  return {
    $or: [
      { name: { $regex: pattern, $options: "i" } },
      { email: { $regex: pattern, $options: "i" } },
    ],
  };
}

adminUsersRouter.get(
  "/customers",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const details: ApiErrorDetail[] = [];
      assertAllowedQueryKeys(req.query, ["search", "page", "limit"], details);
      const pagination = parsePaginationQuery(req.query, details);
      const search = parseString(req.query.search, "search", { maxLength: 160 }, details);
      throwIfInvalid(details);

      const filter: MongoFilter<UserDocument> = {
        $and: [{ role: "Customer" }, userNameSearch(search)],
      };
      const [users, total] = await Promise.all([
        listUsers({ filter, pagination: pagination!.options }),
        countUsers(filter),
      ]);

      sendSuccess(res, users.map((user) => {
        const dto = toUserDto(user);
        return { id: dto.id, name: dto.name, email: dto.email, profile: dto.profile };
      }), {
        meta: { pagination: buildPaginationMeta(pagination!.page, pagination!.limit, total) },
      });
    } catch (error) {
      next(error);
    }
  },
);

adminUsersRouter.get(
  "/customers/:userId",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const userId = parseObjectIdParam(req.params.userId, "userId");
      const user = await findUserById(userId);
      if (!user || user.role !== "Customer") {
        throw new ApiError(404, "NOT_FOUND", "Customer not found.");
      }
      const [total, pending, confirmed, completedEvents] = await Promise.all([
        countBookings({ customerId: userId }),
        countBookings({ customerId: userId, bookingStatus: "Pending" }),
        countBookings({ customerId: userId, bookingStatus: "Confirmed" }),
        countBookings({ customerId: userId, eventProgress: "Completed" }),
      ]);
      const dto = toUserDto(user);
      sendSuccess(res, {
        id: dto.id,
        name: dto.name,
        email: dto.email,
        profile: dto.profile,
        bookingSummary: {
          total,
          pending,
          confirmed,
          completedEvents,
        },
      });
    } catch (error) {
      next(error);
    }
  },
);

adminUsersRouter.get(
  "/managers",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const details: ApiErrorDetail[] = [];
      assertAllowedQueryKeys(
        req.query,
        ["search", "managerActive", "page", "limit"],
        details,
      );
      const pagination = parsePaginationQuery(req.query, details);
      const search = parseString(req.query.search, "search", { maxLength: 160 }, details);
      const managerActive = parseBoolean(req.query.managerActive, "managerActive", details);
      throwIfInvalid(details);

      const conditions: MongoFilter<UserDocument>[] = [
        { role: "Catering Manager" },
        userNameSearch(search),
      ];
      if (managerActive !== undefined) conditions.push({ managerActive });

      const filter: MongoFilter<UserDocument> = { $and: conditions };
      const [users, total] = await Promise.all([
        listUsers({ filter, pagination: pagination!.options }),
        countUsers(filter),
      ]);

      sendSuccess(res, users.map((user) => {
        const dto = toUserDto(user);
        return {
          id: dto.id,
          name: dto.name,
          email: dto.email,
          profile: dto.profile,
          businessProfile: dto.businessProfile,
          ...(user.managerActive !== undefined ? { managerActive: user.managerActive } : {}),
        };
      }), {
        meta: { pagination: buildPaginationMeta(pagination!.page, pagination!.limit, total) },
      });
    } catch (error) {
      next(error);
    }
  },
);

adminUsersRouter.get(
  "/managers/:userId",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const userId = parseObjectIdParam(req.params.userId, "userId");
      const user = await findUserById(userId);
      if (!user || user.role !== "Catering Manager") {
        throw new ApiError(404, "NOT_FOUND", "Catering Manager not found.");
      }
      const [packages, bookings] = await Promise.all([
        listPackages({ filter: { managerId: userId }, pagination: { skip: 0, limit: 100 } }),
        listBookings({ filter: { managerId: userId }, pagination: { skip: 0, limit: 100 } }),
      ]);
      const dto = toUserDto(user);
      sendSuccess(res, {
        id: dto.id,
        name: dto.name,
        email: dto.email,
        profile: dto.profile,
        businessProfile: dto.businessProfile,
        ...(user.managerActive !== undefined ? { managerActive: user.managerActive } : {}),
        packages: packages.map(toPackageDto),
        bookings: bookings.map(toBookingDto),
      });
    } catch (error) {
      next(error);
    }
  },
);

adminUsersRouter.patch(
  "/managers/:userId",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const { managerActive } = parseManagerActivationInput(req.body);
      const userId = parseObjectIdParam(req.params.userId, "userId");
      const updated = await setManagerActiveById(userId, managerActive, new Date());
      if (!updated) {
        throw new ApiError(404, "NOT_FOUND", "Catering Manager not found.");
      }
      sendSuccess(res, { userId: updated._id.toHexString(), activationState: managerActive });
    } catch (error) {
      next(error);
    }
  },
);

adminUsersRouter.patch(
  "/users/:userId/role",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const { role } = parseAdminRoleChangeInput(req.body);
      const userId = parseObjectIdParam(req.params.userId, "userId");
      const adminId = getTrustedUserId(req);
      assertNotSelfRoleChange(adminId, userId);

      const updated = await setRoleById(userId, role, new Date());
      if (!updated) {
        throw new ApiError(404, "NOT_FOUND", "User not found.");
      }
      sendSuccess(res, { userId: updated._id.toHexString(), role: updated.role });
    } catch (error) {
      next(error);
    }
  },
);

adminAccessRequestsRouter.get(
  "/manager-access-requests",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const details: ApiErrorDetail[] = [];
      assertAllowedQueryKeys(
        req.query,
        ["status", "submittedAtFrom", "submittedAtTo", "page", "limit"],
        details,
      );
      const pagination = parsePaginationQuery(req.query, details);
      const status = parseEnumValue(
        req.query.status,
        "status",
        MANAGER_ACCESS_REQUEST_STATUSES,
        details,
      );
      const submittedAtFrom = parseIsoDate(req.query.submittedAtFrom, "submittedAtFrom", {}, details);
      const submittedAtTo = parseIsoDate(req.query.submittedAtTo, "submittedAtTo", {}, details);
      throwIfInvalid(details);

      const conditions: MongoFilter<ManagerAccessRequestDocument>[] = [];
      if (status) conditions.push({ status });
      if (submittedAtFrom || submittedAtTo) {
        const submittedAt: { $gte?: Date; $lte?: Date } = {};
        if (submittedAtFrom) submittedAt.$gte = submittedAtFrom;
        if (submittedAtTo) submittedAt.$lte = submittedAtTo;
        conditions.push({ submittedAt });
      }

      const filter: MongoFilter<ManagerAccessRequestDocument> =
        conditions.length === 0
          ? {}
          : conditions.length === 1
            ? conditions[0]!
            : { $and: conditions };
      const [requests, total] = await Promise.all([
        listManagerAccessRequests({ filter, pagination: pagination!.options }),
        countManagerAccessRequests(filter),
      ]);

      sendSuccess(res, requests.map(toManagerAccessRequestDto), {
        meta: { pagination: buildPaginationMeta(pagination!.page, pagination!.limit, total) },
      });
    } catch (error) {
      next(error);
    }
  },
);

adminAccessRequestsRouter.get(
  "/manager-access-requests/:requestId",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const requestId = parseObjectIdParam(req.params.requestId, "requestId");
      const request = await findManagerAccessRequestById(requestId);
      if (!request) {
        throw new ApiError(404, "NOT_FOUND", "Manager access request not found.");
      }
      const user = await findUserById(request.userId);
      sendSuccess(res, {
        ...toManagerAccessRequestDto(request),
        ...(user
          ? {
              user: {
                id: user._id.toHexString(),
                name: user.name,
                email: user.email,
                role: user.role,
              },
            }
          : {}),
      });
    } catch (error) {
      next(error);
    }
  },
);

adminAccessRequestsRouter.patch(
  "/manager-access-requests/:requestId",
  requireAuth,
  requireRole("Admin"),
  async (req, res, next) => {
    try {
      const { decision } = parseManagerAccessDecisionInput(req.body);
      const requestId = parseObjectIdParam(req.params.requestId, "requestId");
      const adminId = getTrustedUserId(req);
      const existing = await findManagerAccessRequestById(requestId);
      if (!existing) {
        throw new ApiError(404, "NOT_FOUND", "Manager access request not found.");
      }
      assertNotSelfManagerAccessDecision(adminId, existing.userId);
      if (existing.status !== "Pending") {
        throw new ApiError(409, "CONFLICT", "This manager access request has already been decided.");
      }

      const updated = await withMongoTransaction(async (session) => {
        const targetUser = await findUserById(
          existing.userId,
          session ? { session } : undefined,
        );
        assertManagerApprovalEligible(decision, targetUser);

        const decided = await decidePendingManagerAccessRequestById(
          requestId,
          {
            status: decision,
            review: { decidedBy: adminId, decidedAt: new Date() },
            updatedAt: new Date(),
          },
          session ? { session } : undefined,
        );
        if (!decided) {
          throw new ApiError(409, "CONFLICT", "This manager access request has already been decided.");
        }

        const activationRole = managerAccessApprovalRole(decision);
        const user = activationRole
          ? await setRoleById(
              existing.userId,
              activationRole,
              new Date(),
              session ? { session } : undefined,
            )
          : targetUser;
        if (activationRole && !user) {
          throw new ApiError(409, "CONFLICT", "The request user could not be updated.");
        }

        return { decided, user };
      });

      sendSuccess(res, {
        requestId: updated.decided._id.toHexString(),
        status: updated.decided.status,
        userId: existing.userId.toHexString(),
        role: updated.user?.role ?? "Customer",
      });
    } catch (error) {
      next(error);
    }
  },
);
