import { routerMiddleware } from "@marko/run-adapter-node/middleware";
import express from "express";

express().use(routerMiddleware()).listen(process.env.PORT);
