.PHONY: sprite-compare sprite-begin sprite-clear managed-image-check ios-simulator-entry-test ios-simulator-signin-test owner-image-check owner-image android-development ios-simulator-development build-development mobile-sync-development mobile-assets mobile-assets-check android-apk ios-ipa mobile-artifacts android-debug ios-simulator ios-simulator-test mobile-preview mobile-sync setup build dev test lint fmt fmt-check ci sprite-check

setup:
	npm ci
ifneq ($(wildcard www/package.json),)
	npm ci --prefix www
endif

test:
	npm run test -- $(TEST)

build dev lint fmt fmt-check:
	npm run $@

ci: fmt-check lint test build mobile-assets-check
	node --import tsx --test $(if $(RELEASE_WORKERS),--test-concurrency=$(RELEASE_WORKERS)) test/*-release.mjs

managed-image-check: build
	docker build --platform linux/amd64 -f Dockerfile.managed --target links --iidfile dist/release/links-image.id .
	docker build --platform linux/amd64 -f Dockerfile.managed --target access --iidfile dist/release/access-image.id .
	ACCESS_IMAGE="$$(cat dist/release/access-image.id)" LINKS_IMAGE="$$(cat dist/release/links-image.id)" node --import tsx --test test/managed-image.mjs

owner-image-check: owner-image
	node --import tsx test/owner-image.mjs

owner-image: build
	docker build --platform linux/amd64 -f Dockerfile.owner --iidfile dist/release/owner-image.id .

build-development:
	node_modules/.bin/tsc -p tsconfig.build.json
	npm run build:development --prefix www

mobile-preview:
	HERSPACE_CONNECTOR_MODE=preview HERSPACE_SURFACE=managed HERSPACE_BIND_HOST=127.0.0.1 HERSPACE_DB_PATH=data/mobile.db PORT=8096 node_modules/.bin/tsx src/server/index.ts

mobile-assets:
	node scripts/generate-mobile-assets.mjs

mobile-assets-check:
	node scripts/generate-mobile-assets.mjs --check

mobile-sync: mobile-assets-check
	npm run build --prefix www
	node scripts/inspect-release.mjs personal
	node_modules/.bin/cap sync
	node scripts/link-entitlements.mjs
	node scripts/inspect-release.mjs ios android
	diff -rq -x cordova.js -x cordova_plugins.js www/dist ios/App/App/public
	diff -rq -x cordova.js -x cordova_plugins.js www/dist android/app/src/main/assets/public

mobile-sync-development: mobile-assets-check
	npm run build:development --prefix www
	HERSPACE_DEVELOPMENT_SYNC=1 node_modules/.bin/cap sync
	node scripts/link-entitlements.mjs
	diff -rq -x cordova.js -x cordova_plugins.js dist/development/www ios/App/App/public
	diff -rq -x cordova.js -x cordova_plugins.js dist/development/www android/app/src/main/assets/public

android-apk: mobile-sync
	node scripts/mobile-release.mjs

ios-ipa: mobile-sync
	node scripts/ios-release.mjs

mobile-artifacts:
	node --import tsx scripts/package-mobile.mjs

android-debug: mobile-sync
	cd android && ./gradlew :app:assembleDebug

android-development: mobile-sync-development
	cd android && ./gradlew :app:assembleDebug -PdevelopmentClient

IOS_DERIVED_DATA ?= $(CURDIR)/ios/DerivedData
IOS_STARTUP_SELECTION := $(findstring BundledStartupTests,$(IOS_TEST_SELECTION))
IOS_CLOSED_APP := $(IOS_DERIVED_DATA)/Build/Products/Release-iphonesimulator/App.app
ifneq ($(IOS_STARTUP_SELECTION),)
ios-simulator-entry-test: ios-simulator
endif
IOS_TEST_TARGETS := ios-simulator-test ios-simulator-entry-test ios-simulator-signin-test
ios-simulator-development ios-simulator-test: mobile-sync-development
ios-simulator ios-simulator-entry-test ios-simulator-signin-test: mobile-sync
ios-simulator-signin-test: IOS_TEST_SELECTION=-only-testing:HerSpaceUITests/ConnectedEntryTests
ios-simulator-entry-test: IOS_TEST_SELECTION=-only-testing:HerSpaceUITests/PersonalEntryTests
ios-simulator ios-simulator-entry-test ios-simulator-signin-test ios-simulator-development ios-simulator-test:
	$(if $(and $(filter ios-simulator-entry-test,$@),$(IOS_STARTUP_SELECTION)),HERSPACE_LOCAL_REHEARSAL=1 node scripts/check-ios-startup.mjs install "$(IOS_CLOSED_APP)")
	xcodebuild -project ios/App/App.xcodeproj -scheme App -sdk iphonesimulator \
		-configuration $(if $(filter ios-simulator ios-simulator-entry-test ios-simulator-signin-test,$@),Release,Debug) NODE_BINARY="$(shell command -v node)" -destination "id=$${IOS_SIMULATOR_ID:?Set IOS_SIMULATOR_ID to a dedicated iPhone simulator}" \
		-derivedDataPath "$(IOS_DERIVED_DATA)$(if $(filter $(IOS_TEST_TARGETS),$@),/TestBuilds)" CODE_SIGN_IDENTITY="-" -parallel-testing-enabled NO $(IOS_TEST_SELECTION) \
		$(if $(filter $(IOS_TEST_TARGETS),$@),test,build)
	$(if $(filter ios-simulator,$@),node scripts/ios-release.mjs --check-app "$(IOS_CLOSED_APP)")
	$(if $(and $(filter ios-simulator-entry-test,$@),$(IOS_STARTUP_SELECTION)),HERSPACE_LOCAL_REHEARSAL=1 node scripts/check-ios-startup.mjs verify "$(IOS_CLOSED_APP)")

sprite-check:
	@node --import tsx scripts/sprite-check.mjs observe

sprite-compare:
	@node --import tsx scripts/sprite-check.mjs compare

sprite-begin:
	@node --import tsx scripts/sprite-check.mjs begin

sprite-clear:
	@node --import tsx scripts/sprite-check.mjs clear
