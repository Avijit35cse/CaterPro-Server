import { Router } from "express";
import { categoryRouter, packageRouter } from "../modules/packages/catalog.routes.js";
import { meRouter } from "../modules/users/me.routes.js";

export const v1Router = Router();

// Public catalog endpoints are mounted without requireAuth.
v1Router.use("/categories", categoryRouter);
v1Router.use("/packages", packageRouter);

// Domain module routers are mounted here as they are implemented.
v1Router.use("/me", meRouter);
