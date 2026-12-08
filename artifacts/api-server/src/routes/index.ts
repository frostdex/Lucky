import { Router, type IRouter } from "express";
import balancesRouter from "./balances";
import healthRouter from "./health";

const router: IRouter = Router();

router.use(healthRouter);
router.use(balancesRouter);

export default router;
