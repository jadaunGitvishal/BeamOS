'use strict';

// Every write of personal data, without PII keys: test/helpers/pii-write-paths.js.
require('./helpers/pii-write-paths').runWritePaths({ keys: false });
