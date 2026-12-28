.PHONY: setup build dev test lint fmt fmt-check ci sprite-check

setup:
	npm ci
ifneq ($(wildcard www/package.json),)
	npm ci --prefix www
endif

test:
	npm run test -- $(TEST)

build dev lint fmt fmt-check:
	npm run $@

ci: fmt-check lint test build

sprite-check:
	curl --fail --silent --show-error "$${HERSPACE_SPRITE_URL:?Set HERSPACE_SPRITE_URL}/api/health"
