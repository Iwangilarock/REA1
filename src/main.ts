import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { NestExpressApplication } from "@nestjs/platform-express";
import { join } from "node:path";
import { AppModule } from "./app.module.js";
import { getDb } from "./db.js";
import { DomainErrorFilter } from "./http/error.filter.js";

async function bootstrap() {
  await getDb();
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.useBodyParser("json", { limit: "10mb" });
  app.useStaticAssets(join(process.cwd(), "public"));
  app.useGlobalFilters(new DomainErrorFilter());
  const port = Number(process.env.PORT ?? 3021);
  await app.listen(port);
  console.log(`listening on ${port}`);
}

bootstrap();
