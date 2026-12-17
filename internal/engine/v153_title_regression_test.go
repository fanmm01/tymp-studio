package engine_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

// TestV153_TitleAndMultiWorkExtractionRegressions guards against the v1.5.0-v1.5.2 regression
// where titles starting with A-G, digits, or non-ASCII (Chinese) characters had find_metadata_end()==0,
// placing the title in row->music and causing work_titles/work_authors to become empty or fail multi-work split.
func TestV153_TitleAndMultiWorkExtractionRegressions(t *testing.T) {
	eng := newV144Engine(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	type astWork struct {
		Index  int    `json:"index"`
		Title  string `json:"title"`
		Author string `json:"author"`
	}
	type astResp struct {
		Works []astWork `json:"works"`
	}

	cases := []struct {
		name  string
		score string
		want  []astWork
	}{
		{
			name: "Chinese title with trailing line comment and leading comments",
			score: "// header comment\n" +
				"/* multi-line\n   comment */\n" +
				"如梦人生 by 范逸徐 // 2026\n" +
				"instruments:Vocal\n" +
				"  { |4/4 |=C |vb120 }||        |\n" +
				"                  >4||1 2 3 4 |\n" +
				"                   }||        |\n",
			want: []astWork{{Index: 0, Title: "如梦人生", Author: "范逸徐"}},
		},
		{
			name: "A-G leading letter title",
			score: "Demo by Tester\n" +
				"instruments:PNO\n" +
				"  { |4/4 |=C |vb120 }||        |\n" +
				"                  *4||1 2 3 4 |\n" +
				"                   }||        |\n",
			want: []astWork{{Index: 0, Title: "Demo", Author: "Tester"}},
		},
		{
			name: "Parenthesized prefix title",
			score: "(序曲) 晨光 by 作曲家\n" +
				"instruments:PNO\n" +
				"  { |4/4 |=C |vb120 }||        |\n" +
				"                  *4||1 2 3 4 |\n" +
				"                   }||        |\n",
			want: []astWork{{Index: 0, Title: "(序曲) 晨光", Author: "作曲家"}},
		},
		{
			name: "Multi-work with A-G, Chinese, and inline block comment titles",
			score: "FirstWork by Alice\n" +
				"instruments:PNO\n" +
				"  { |4/4 |=C |vb120 }||        |\n" +
				"                  *4||1 2 3 4 |\n" +
				"                   }||        |\n" +
				"\n" +
				"第二乐章 by 范逸徐 // 续\n" +
				"instruments:PNO\n" +
				"  { |3/4 |=G |vb96  }||      |\n" +
				"                  *4||5 6 7 |\n" +
				"                   }||      |\n" +
				"\n" +
				"/* movement 3 */ Act III by Charlie\n" +
				"instruments:PNO\n" +
				"  { |4/4 |=F |vb100 }||        |\n" +
				"                  *4||1 3 5 6 |\n" +
				"                   }||        |\n",
			want: []astWork{
				{Index: 0, Title: "FirstWork", Author: "Alice"},
				{Index: 1, Title: "第二乐章", Author: "范逸徐"},
				{Index: 2, Title: "Act III", Author: "Charlie"},
			},
		},
		{
			name: "Score without title line starts directly with instruments",
			score: "instruments:PNO\n" +
				"  { |4/4 |=C |vb120 }||        |\n" +
				"                  *4||1 2 3 4 |\n" +
				"                   }||        |\n",
			want: []astWork{{Index: 0, Title: "", Author: ""}},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := eng.ParseAST(ctx, tc.score, false)
			if err != nil {
				t.Fatalf("ParseAST failed: %v", err)
			}
			var got astResp
			if err := json.Unmarshal(raw, &got); err != nil {
				t.Fatalf("unmarshal AST failed: %v\nraw=%s", err, string(raw))
			}
			if len(got.Works) != len(tc.want) {
				t.Fatalf("works count mismatch: got %d (%+v), want %d (%+v)", len(got.Works), got.Works, len(tc.want), tc.want)
			}
			for i := range tc.want {
				if got.Works[i].Title != tc.want[i].Title || got.Works[i].Author != tc.want[i].Author {
					t.Fatalf("work[%d] mismatch: got (%q, %q), want (%q, %q)",
						i, got.Works[i].Title, got.Works[i].Author, tc.want[i].Title, tc.want[i].Author)
				}
			}
		})
	}
}
