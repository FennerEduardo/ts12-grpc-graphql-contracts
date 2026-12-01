# ADR 001: Architecture Decisions for Compilación e Implementación de Contratos gRPC y GraphQL en gherkin-ai

## Status
Accepted

## Context
Project requiring structured implementation matching Gherkin specification.

## Decisions
- **Architecture Style**: Monolith Architecture (MVC / Monolithic) (monolith)
- **Primary Backend Language**: typescript
- **Backend Framework**: nestjs (^12.1.0)
- **ORM / Persistence**: prisma (@prisma/client@^7.10.0)
- **Validation**: zod (zod@^4.6.7)
- **Authentication**: jwt-bcrypt (bcrypt cost factor 12, JWT TTL 3600s)
- **Backend Testing Framework**: vitest (vitest@^4.1.0, @vitest/coverage-v8)

## Prohibited Layer Dependencies
Domain core must NOT import:
- `direct SQL string interpolation`
- `global state mutation`
- `express`
- `@nestjs/common`
- `prisma`
- `typeorm`
