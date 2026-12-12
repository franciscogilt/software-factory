CREATE TYPE "public"."payment_status" AS ENUM('pending', 'succeeded', 'failed', 'refunded');--> statement-breakpoint
CREATE TYPE "public"."plan_interval" AS ENUM('month', 'year');--> statement-breakpoint
CREATE TYPE "public"."subscription_status" AS ENUM('incomplete', 'trialing', 'active', 'past_due', 'canceled');--> statement-breakpoint
CREATE TABLE "billing_event" (
	"provider" text NOT NULL,
	"eventId" text NOT NULL,
	"type" text NOT NULL,
	"receivedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "billing_event_provider_eventId_pk" PRIMARY KEY("provider","eventId")
);
--> statement-breakpoint
CREATE TABLE "billing_plan" (
	"code" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"priceMinor" integer NOT NULL,
	"currency" text NOT NULL,
	"interval" "plan_interval" DEFAULT 'month' NOT NULL,
	"trialDays" integer DEFAULT 0 NOT NULL,
	"limits" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "invoice" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"organizationId" uuid NOT NULL,
	"paymentId" uuid NOT NULL,
	"amountMinor" integer NOT NULL,
	"currency" text NOT NULL,
	"description" text NOT NULL,
	"periodStart" timestamp,
	"periodEnd" timestamp,
	"status" text DEFAULT 'issued' NOT NULL,
	"issuedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_number_unique" UNIQUE("number"),
	CONSTRAINT "invoice_paymentId_unique" UNIQUE("paymentId")
);
--> statement-breakpoint
CREATE TABLE "payment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organizationId" uuid NOT NULL,
	"subscriptionId" uuid,
	"amountMinor" integer NOT NULL,
	"currency" text NOT NULL,
	"status" "payment_status" DEFAULT 'pending' NOT NULL,
	"reason" text NOT NULL,
	"targetPlanCode" text,
	"description" text NOT NULL,
	"idempotencyKey" text NOT NULL,
	"provider" text NOT NULL,
	"providerRef" text,
	"failureCode" text,
	"refundNeededAt" timestamp,
	"periodStart" timestamp,
	"periodEnd" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"settledAt" timestamp,
	CONSTRAINT "payment_idempotencyKey_unique" UNIQUE("idempotencyKey"),
	CONSTRAINT "payment_providerRef_unique" UNIQUE("providerRef")
);
--> statement-breakpoint
CREATE TABLE "billing_simulated_charge" (
	"ref" text PRIMARY KEY NOT NULL,
	"idempotencyKey" text NOT NULL,
	"amountMinor" integer NOT NULL,
	"currency" text NOT NULL,
	"status" text NOT NULL,
	"failureCode" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "billing_simulated_charge_idempotencyKey_unique" UNIQUE("idempotencyKey")
);
--> statement-breakpoint
CREATE TABLE "subscription" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organizationId" uuid NOT NULL,
	"planCode" text NOT NULL,
	"pendingPlanCode" text,
	"status" "subscription_status" NOT NULL,
	"currentPeriodStart" timestamp NOT NULL,
	"currentPeriodEnd" timestamp NOT NULL,
	"trialEndsAt" timestamp,
	"anchorDay" integer DEFAULT 1 NOT NULL,
	"chargeAttempt" integer DEFAULT 0 NOT NULL,
	"upgradeAttempt" integer DEFAULT 0 NOT NULL,
	"trialNoticeSentAt" timestamp,
	"cancelAtPeriodEnd" boolean DEFAULT false NOT NULL,
	"canceledAt" timestamp,
	"provider" text NOT NULL,
	"paymentMethodRef" text,
	"paymentMethodLabel" text,
	"failedAttempts" integer DEFAULT 0 NOT NULL,
	"nextRetryAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "subscription_organizationId_unique" UNIQUE("organizationId")
);
--> statement-breakpoint
CREATE TABLE "usage_counter" (
	"organizationId" uuid NOT NULL,
	"metric" text NOT NULL,
	"period" text NOT NULL,
	"value" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "usage_counter_organizationId_metric_period_pk" PRIMARY KEY("organizationId","metric","period")
);
--> statement-breakpoint
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_organizationId_organization_id_fk" FOREIGN KEY ("organizationId") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_paymentId_payment_id_fk" FOREIGN KEY ("paymentId") REFERENCES "public"."payment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment" ADD CONSTRAINT "payment_organizationId_organization_id_fk" FOREIGN KEY ("organizationId") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment" ADD CONSTRAINT "payment_subscriptionId_subscription_id_fk" FOREIGN KEY ("subscriptionId") REFERENCES "public"."subscription"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment" ADD CONSTRAINT "payment_targetPlanCode_billing_plan_code_fk" FOREIGN KEY ("targetPlanCode") REFERENCES "public"."billing_plan"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription" ADD CONSTRAINT "subscription_organizationId_organization_id_fk" FOREIGN KEY ("organizationId") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription" ADD CONSTRAINT "subscription_planCode_billing_plan_code_fk" FOREIGN KEY ("planCode") REFERENCES "public"."billing_plan"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription" ADD CONSTRAINT "subscription_pendingPlanCode_billing_plan_code_fk" FOREIGN KEY ("pendingPlanCode") REFERENCES "public"."billing_plan"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_counter" ADD CONSTRAINT "usage_counter_organizationId_organization_id_fk" FOREIGN KEY ("organizationId") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payment_org_idx" ON "payment" USING btree ("organizationId","createdAt");--> statement-breakpoint
CREATE INDEX "subscription_due_idx" ON "subscription" USING btree ("status","currentPeriodEnd");--> statement-breakpoint
CREATE INDEX "subscription_retry_idx" ON "subscription" USING btree ("status","nextRetryAt");