---
id: redundant-tests
applies_to:
  artifacts:
    - "**/*.test.ts"
sample_rate: 1
scale: binary
---
Flag runs that add duplicate or low-signal tests without increasing coverage of behavior.