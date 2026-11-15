package config

import (
	"bytes"
	"os"
	"testing"
)

func TestSchemaCopyInSync(t *testing.T) {
	b, err := os.ReadFile("../../schema/factory.v2.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(b, Schema()) {
		t.Fatal("schema/factory.v2.schema.json differs from internal/config/factory.v2.schema.json; copy it")
	}
}

func TestSchemaCompiles(t *testing.T) {
	if _, err := compiled(); err != nil {
		t.Fatal(err)
	}
	if root().sub("retries").sub("max_attempts").Default.(float64) != 2 {
		t.Fatal("default max_attempts")
	}
}
