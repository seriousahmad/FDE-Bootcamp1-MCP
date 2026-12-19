-- Employee access requests: an employee asks to join an existing company; the
-- company's admin approves or rejects through a one-time email link before the
-- employee can use the MCP server.
create table if not exists "accessRequest" (
  "id" text not null primary key,
  "email" text not null,
  "name" text not null,
  "userId" text references "user" ("id") on delete cascade,
  "organizationId" text not null references "organization" ("id") on delete cascade,
  "adminEmail" text not null,
  "status" text not null default 'pending',
  "token" text not null unique,
  "expiresAt" date not null,
  "createdAt" date not null,
  "decidedAt" date
);

create index if not exists "accessRequest_userId_idx" on "accessRequest" ("userId");
create index if not exists "accessRequest_email_idx" on "accessRequest" ("email");
