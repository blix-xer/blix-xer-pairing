import "dotenv/config";
import express from "express";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = express();
const port = Number(process.env.PORT || 3000);
const filename = fileURLToPath(import.meta.url);
const dirname = path.dirname(filename);
const projectRoot = path.resolve(dirname, "..");

app.disable("x-powered-by");
app.use(helmet());
app.use(express.json({ limit: "16kb" }));

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many requests. Please try again later." }
});

app.get("/api/health", (_request, response) => {
  response.json({ ok: true, service: "blix-xer-pairing" });
});

app.use("/api", apiLimiter);

app.use(express.static(path.join(projectRoot, "public"), {
  extensions: ["html"],
  maxAge: process.env.NODE_ENV === "production" ? "1h" : 0
}));

app.use((request, response) => {
  if (request.path.startsWith("/api/")) {
    return response.status(404).json({ error: "API route not found." });
  }

  return response.status(404).send("Page not found.");
});

app.listen(port, "0.0.0.0", () => {
  console.log(`Pairing website foundation listening on port ${port}`);
});