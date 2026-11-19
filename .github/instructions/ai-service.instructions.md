---
applyTo: "ai_service/**/*.py"
---

Follow AGENTS.md and docs/engineering/ZANA-PROJECT-PROFILE.md. Validate inputs, authenticate service-to-service requests, protect business/customer data, distinguish forecasts from actuals and handle insufficient data explicitly. AI output must not directly mutate financial, payment or inventory state. CI currently uses requirements.txt and pytest; verify current workflow before changing dependency management.
