// Test-only harness (never installed): drives the xiegent-focus selection rules over recorded
// chains. Compiled together with extensions/xiegent-ux/notify/focus-launcher.cs, it keeps the
// rules deterministic and checkable without live processes, windows, or PowerShell.
//
// Modes:
//   select <file>                one candidate per line, tab-separated:
//                                pid<TAB>name<TAB>hwnd<TAB>class<TAB>title<TAB>visible(0/1)<TAB>ptyHosted(0/1)
//                                prints exactly one line: null or one chosen-object JSON.
//   walk <file> <pid> <maxHops>  lines pid<TAB>parent; prints AncestorIds joined with commas.
//   explain <pid>                BuildChain + SelectFocus on the live system; prints one JSON line.

using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;

namespace XiegentFocus
{
	internal static class SelectFixture
	{
		private static int Main(string[] args)
		{
			if (args.Length < 1) return 1;
			string mode = args[0];
			if (mode == "select")
			{
				if (args.Length != 2) return 1;
				List<FocusCandidate> chain = ReadChain(args[1]);
				FocusCandidate chosen = Launcher.SelectFocus(chain);
				Console.Out.WriteLine(chosen == null ? "null" : ToJson(chosen));
				return 0;
			}
			if (mode == "walk")
			{
				if (args.Length != 4) return 1;
				Dictionary<int, int> parentOf = new Dictionary<int, int>();
				string[] lines = File.ReadAllLines(args[1]);
				for (int i = 0; i < lines.Length; i++)
				{
					if (string.IsNullOrWhiteSpace(lines[i])) continue;
					string[] parts = lines[i].Split('\t');
					if (parts.Length < 2) continue;
					int id;
					int parent;
					if (!int.TryParse(parts[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out id)) continue;
					if (!int.TryParse(parts[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out parent)) continue;
					parentOf[id] = parent;
				}
				int start;
				int hops;
				if (!int.TryParse(args[2], NumberStyles.Integer, CultureInfo.InvariantCulture, out start)) return 1;
				if (!int.TryParse(args[3], NumberStyles.Integer, CultureInfo.InvariantCulture, out hops)) return 1;
				List<int> ids = Launcher.AncestorIds(start, parentOf, hops);
				StringBuilder sb = new StringBuilder();
				for (int i = 0; i < ids.Count; i++)
				{
					if (i > 0) sb.Append(',');
					sb.Append(ids[i].ToString(CultureInfo.InvariantCulture));
				}
				Console.Out.WriteLine(sb.ToString());
				return 0;
			}
			if (mode == "explain")
			{
				if (args.Length != 2) return 1;
				int pid;
				if (!int.TryParse(args[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out pid)) return 1;
				List<FocusCandidate> chain = Launcher.BuildChain(pid);
				FocusCandidate chosen = Launcher.SelectFocus(chain);
				StringBuilder sb = new StringBuilder();
				sb.Append("{\"chain\":[");
				for (int i = 0; i < chain.Count; i++)
				{
					if (i > 0) sb.Append(',');
					sb.Append(ToJson(chain[i]));
				}
				sb.Append("],\"chosen\":");
				sb.Append(chosen == null ? "null" : ToJson(chosen));
				sb.Append('}');
				Console.Out.WriteLine(sb.ToString());
				return 0;
			}
			return 1;
		}

		private static List<FocusCandidate> ReadChain(string path)
		{
			List<FocusCandidate> chain = new List<FocusCandidate>();
			string[] lines = File.ReadAllLines(path);
			for (int i = 0; i < lines.Length; i++)
			{
				if (string.IsNullOrEmpty(lines[i])) continue;
				string[] parts = lines[i].Split('\t');
				if (parts.Length < 7) continue;
				chain.Add(new FocusCandidate
				{
					Pid = ParseInt(parts[0]),
					Name = parts[1],
					Hwnd = ParseLong(parts[2]),
					ClassName = parts[3],
					Title = parts[4],
					Visible = parts[5] == "1",
					PtyHosted = parts[6] == "1",
				});
			}
			return chain;
		}

		private static int ParseInt(string value)
		{
			int parsed;
			return int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed)
				? parsed
				: 0;
		}

		private static long ParseLong(string value)
		{
			long parsed;
			return long.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed)
				? parsed
				: 0L;
		}

		private static string ToJson(FocusCandidate candidate)
		{
			StringBuilder sb = new StringBuilder();
			sb.Append('{');
			sb.Append("\"pid\":");
			sb.Append(candidate.Pid.ToString(CultureInfo.InvariantCulture));
			sb.Append(",\"name\":");
			AppendString(sb, candidate.Name);
			sb.Append(",\"hwnd\":");
			sb.Append(candidate.Hwnd.ToString(CultureInfo.InvariantCulture));
			sb.Append(",\"class\":");
			AppendString(sb, candidate.ClassName);
			sb.Append(",\"title\":");
			AppendString(sb, candidate.Title);
			sb.Append('}');
			return sb.ToString();
		}

		private static void AppendString(StringBuilder sb, string value)
		{
			sb.Append('"');
			if (value != null)
			{
				for (int i = 0; i < value.Length; i++)
				{
					char c = value[i];
					if (c == '"' || c == '\\')
					{
						sb.Append('\\');
						sb.Append(c);
					}
					else if (c < 0x20)
					{
						sb.Append("\\u");
						sb.Append(((int)c).ToString("x4", CultureInfo.InvariantCulture).ToUpperInvariant());
					}
					else
					{
						sb.Append(c);
					}
				}
			}
			sb.Append('"');
		}
	}
}
