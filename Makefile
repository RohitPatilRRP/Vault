.PHONY: start dev db-start db-init db-seed db-truncate install stop help

PG_CONTAINER ?= investiq-postgres

help:
	@echo "Vault targets:"
	@echo "  make start        Start PostgreSQL, init schema, and run Vault server"
	@echo "  make dev          Start PostgreSQL, init schema, and run with --watch"
	@echo "  make db-start     Start $(PG_CONTAINER) container"
	@echo "  make db-init      Create vault schema and tables"
	@echo "  make db-seed      Seed demo data"
	@echo "  make db-truncate  Truncate all tables in vault schema"
	@echo "  make stop         Stop $(PG_CONTAINER) container"

install:
	@test -d node_modules || npm install

db-start:
	@if command -v podman >/dev/null 2>&1 && podman ps -a --format '{{.Names}}' | grep -qx '$(PG_CONTAINER)'; then \
		podman start $(PG_CONTAINER); \
	elif command -v docker >/dev/null 2>&1; then \
		docker compose up -d; \
	else \
		echo "Using external PostgreSQL from .env"; \
	fi
	@sleep 2

db-init: db-start
	npm run db:init

db-seed: db-start
	npm run db:seed

db-truncate: db-start
	npm run db:truncate

start: install db-init
	npm start

dev: install db-init
	npm run dev

stop:
	@if command -v podman >/dev/null 2>&1 && podman ps --format '{{.Names}}' | grep -qx '$(PG_CONTAINER)'; then \
		podman stop $(PG_CONTAINER); \
	elif command -v docker >/dev/null 2>&1; then \
		docker compose down; \
	fi
