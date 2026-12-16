package main

import "testing"

func TestHTMLToPlainText(t *testing.T) {
	cases := []struct{ in, want string }{
		{"<p>Anlagendruck zu niedrig</p>", "Anlagendruck zu niedrig"},
		{"<ul><li><p>Anlage auf Dichtheit prüfen.</p></li><li><p>Wasser nachfüllen.</p></li></ul>",
			"• Anlage auf Dichtheit prüfen.\n• Wasser nachfüllen."},
		{"<ol><li>Erst</li><li>Dann</li></ol><p>Ende</p>", "1. Erst\n2. Dann\nEnde"},
		{"<p>Temperatur &lt; 5&nbsp;°C</p><script>x</script>", "Temperatur < 5 °C\nx"},
		{"<titel>Hinweis</titel>Text <q>zitiert</q>", "Hinweis\nText zitiert"},
		{"ohne Markup", "ohne Markup"},
	}
	for _, c := range cases {
		if got := htmlToPlainText(c.in); got != c.want {
			t.Errorf("htmlToPlainText(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestMaterialNumberFromSerial(t *testing.T) {
	cases := map[string]string{
		"7975836123456789":   "7975836",
		" 7571234000000001 ": "7571234",
		"Z012345678901234":   "",
		"797583":             "",
		"":                   "",
	}
	for in, want := range cases {
		if got := materialNumberFromSerial(in); got != want {
			t.Errorf("materialNumberFromSerial(%q) = %q, want %q", in, got, want)
		}
	}
}
