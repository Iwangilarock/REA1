import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from "@nestjs/common";
import type { Response } from "express";
import { LedgerError } from "../ledger.js";

@Catch()
export class DomainErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    if (exception instanceof LedgerError) {
      res.status(exception.status).json({ error: exception.name, message: exception.message });
      return;
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      const message = typeof body === "string" ? body : (body as { message?: unknown }).message ?? exception.message;
      res.status(status).json({ error: exception.name, message });
      return;
    }
    const message = exception instanceof Error ? exception.message : "Internal error";
    res.status(500).json({ error: "InternalError", message });
  }
}
