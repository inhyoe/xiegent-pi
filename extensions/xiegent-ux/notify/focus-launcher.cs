// xiegent-focus launcher: the windowless shim a toast click runs.
//
// The registry value HKCU\Software\Classes\xiegent-focus\shell\open\command is
//   "<home>\.xiegent\bin\xiegent-focus.exe" "%1"
// Clicking a toast goes through explorer.exe, so this process itself holds the foreground-activation
// right, and it does the whole raise here: it walks the URI pid's parent chain (one Toolhelp
// snapshot, at most 16 hops, stopping on a cycle), collects the ancestors' main windows, picks the
// first one that is the user's terminal (skipping shell processes, ConPTY frames, console windows
// behind a pty-hosted terminal, and invisible windows), and raises it. The PowerShell version of
// this walk cost seconds before its single WMI process query even returned, and PowerShell start and
// Add-Type added more; in-process it is far under a second and no console window ever appears.
//
// The only accepted argument is xiegent-focus:<1-10 ASCII digits>, with an optional trailing slash.
// The digits become an int and are used only as a process id. No process is started, no file is read
// or written, nothing is printed on any path.
//
// Exit codes: 0 handled (raised, or nothing to raise), 2 bad arguments.

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

namespace XiegentFocus
{
	// One ancestor window on the walk, ordered nearest ancestor first.
	public sealed class FocusCandidate
	{
		public int Pid;
		public string Name;
		public long Hwnd;
		public string ClassName;
		public string Title;
		public bool Visible;
		public bool PtyHosted;
	}

	internal static class Launcher
	{
		// [0-9], not \d: \d would also accept non-ASCII digits, which the registry command never sends.
		private static readonly Regex UriPattern = new Regex(
			@"\Axiegent-focus:([0-9]{1,10})/?\z",
			RegexOptions.CultureInvariant);

		// Upper bound on the parent walk.
		private const int MaxHops = 16;

		// Shell processes whose windows are never the user's terminal; the walk stops at them.
		private static readonly string[] ShellNames =
		{
			"explorer", "launcher", "shell", "dwm", "textinputhost", "applicationframehost",
		};

		// Terminal apps that host a pty: a console window under them is not the frame to raise.
		private static readonly string[] PtyHostNames =
		{
			"warp", "windowsterminal", "wezterm-gui", "alacritty", "code", "cursor",
		};

		// ConPTY host window: an empty pseudo console frame, never the user's terminal.
		private const string PseudoClass = "PseudoConsoleWindow";

		// Classic console host window class; real only when no pty-hosted terminal is above it.
		private const string ConsoleClass = "ConsoleWindowClass";

		private static int Main(string[] args)
		{
			if (args.Length != 1) return 2;
			Match match = UriPattern.Match(args[0]);
			if (!match.Success) return 2;
			// The digits must fit an int; the value is the only thing the URI ever contributes.
			int pid;
			if (!int.TryParse(match.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out pid)) return 2;
			if (pid <= 0) return 0;

			try
			{
				FocusCandidate chosen = SelectFocus(BuildChain(pid));
				if (chosen != null && chosen.Hwnd > 0) Raise(new IntPtr(chosen.Hwnd));
			}
			catch
			{
				// A click that cannot focus anything must stay silent.
			}
			return 0;
		}

		// The ancestor chain of a process (itself first, at most maxHops), stopping on a cycle.
		internal static List<int> AncestorIds(int pid, IDictionary<int, int> parentOf, int maxHops)
		{
			List<int> ids = new List<int>();
			HashSet<int> visited = new HashSet<int>();
			int current = pid;
			for (int hop = 0; hop < maxHops; hop++)
			{
				if (current <= 0 || !visited.Add(current)) break;
				ids.Add(current);
				int parent;
				if (parentOf == null || !parentOf.TryGetValue(current, out parent)) break;
				current = parent;
			}
			return ids;
		}

		// True when the name names a shell process (explorer and friends).
		internal static bool IsShellName(string name)
		{
			if (name == null) name = "";
			name = name.ToLowerInvariant();
			for (int i = 0; i < ShellNames.Length; i++)
			{
				if (ShellNames[i] == name) return true;
			}
			return false;
		}

		// Pick the window to raise from walked records (nearest ancestor first), or null.
		internal static FocusCandidate SelectFocus(IList<FocusCandidate> chain)
		{
			if (chain == null) return null;
			for (int i = 0; i < chain.Count; i++)
			{
				FocusCandidate record = chain[i];
				// explorer.exe (and the rest of the shell) is never focused: stop before it, and do
				// not consider anything above it either.
				if (IsShellName(record.Name)) break;
				if (record.Hwnd <= 0) continue;
				string cls = record.ClassName ?? "";
				// An empty ConPTY frame is never the user's terminal.
				if (string.Equals(cls, PseudoClass, StringComparison.OrdinalIgnoreCase)) continue;
				// A classic console window is the pty's, not the terminal frame, when a pty host is above.
				if (string.Equals(cls, ConsoleClass, StringComparison.OrdinalIgnoreCase) && record.PtyHosted) continue;
				// Hidden windows cannot be raised meaningfully.
				if (!record.Visible) continue;
				return new FocusCandidate
				{
					Pid = record.Pid,
					Name = record.Name ?? "",
					Hwnd = record.Hwnd,
					ClassName = cls,
					Title = record.Title ?? "",
					Visible = record.Visible,
					PtyHosted = record.PtyHosted,
				};
			}
			return null;
		}

		// Walk the parent chain of the target and collect one record per ancestor main window.
		// Never raises: any failure just leaves the chain short or empty.
		internal static List<FocusCandidate> BuildChain(int pid)
		{
			List<FocusCandidate> chain = new List<FocusCandidate>();
			Dictionary<int, int> parentOf = new Dictionary<int, int>();
			Dictionary<int, string> nameOf = new Dictionary<int, string>();
			SnapshotProcesses(parentOf, nameOf);
			Dictionary<int, IntPtr> mainWindowOf = EnumerateMainWindows();

			HashSet<int> visited = new HashSet<int>();
			int current = pid;
			for (int hop = 0; hop < MaxHops; hop++)
			{
				if (current <= 0 || !visited.Add(current)) break;

				string name = NameOf(current, nameOf);
				// explorer.exe (and the rest of the shell) is never focused: stop before it.
				if (IsShellName(name)) break;

				IntPtr handle = MainWindowHandle(current, mainWindowOf);
				if (handle != IntPtr.Zero)
				{
					bool visible = false;
					try { visible = IsWindowVisible(handle); } catch { visible = false; }
					string cls = WindowClass(handle);
					// SelectFocus reads ptyHosted only when the class is ConsoleWindowClass.
					bool ptyHosted = false;
					if (string.Equals(cls, ConsoleClass, StringComparison.OrdinalIgnoreCase)) ptyHosted = IsPtyHostedTerminal(current, parentOf, nameOf);
					chain.Add(new FocusCandidate
					{
						Pid = current,
						Name = name,
						Hwnd = handle.ToInt64(),
						ClassName = cls,
						Title = WindowTitle(handle),
						Visible = visible,
						PtyHosted = ptyHosted,
					});
				}

				int parent;
				if (!parentOf.TryGetValue(current, out parent)) break;
				current = parent;
			}
			return chain;
		}

		// Restore (if minimized) and raise the window, with the input-attachment fallback.
		internal static void Raise(IntPtr hwnd)
		{
			if (hwnd == IntPtr.Zero) return;
			if (IsIconic(hwnd)) ShowWindow(hwnd, 9); // SW_RESTORE = 9
			if (SetForegroundWindow(hwnd)) return;

			// Windows refuses the raise while another process owns the foreground; attaching our
			// input queue to the foreground thread allows it, and we detach again right after.
			uint foregroundThread = 0;
			try
			{
				IntPtr foreground = GetForegroundWindow();
				if (foreground != IntPtr.Zero)
				{
					foregroundThread = GetWindowThreadProcessId(foreground, IntPtr.Zero);
				}
			}
			catch
			{
				foregroundThread = 0;
			}
			uint ourThread = 0;
			try { ourThread = GetCurrentThreadId(); } catch { ourThread = 0; }

			bool attached = false;
			try
			{
				if (foregroundThread != 0 && ourThread != 0 && foregroundThread != ourThread)
				{
					attached = AttachThreadInput(foregroundThread, ourThread, true);
				}
				BringWindowToTop(hwnd);
				SetForegroundWindow(hwnd);
			}
			finally
			{
				if (attached) AttachThreadInput(foregroundThread, ourThread, false);
			}
		}

		private static string NameOf(int pid, IDictionary<int, string> nameOf)
		{
			string name;
			if (pid > 0 && nameOf.TryGetValue(pid, out name) && name != null) return name;
			return "";
		}

		// True when a pty-hosted terminal is among the ancestors of a process (itself included).
		private static bool IsPtyHostedTerminal(int pid, IDictionary<int, int> parentOf, IDictionary<int, string> nameOf)
		{
			List<int> ids = AncestorIds(pid, parentOf, MaxHops);
			for (int i = 0; i < ids.Count; i++)
			{
				string name = NameOf(ids[i], nameOf);
				for (int j = 0; j < PtyHostNames.Length; j++)
				{
					if (PtyHostNames[j] == name) return true;
				}
			}
			return false;
		}

		// Main window handle of a process from the one-pass enumeration, or zero when it has none
		// (or has exited). One Process.MainWindowHandle per ancestor re-runs the whole window
		// enumeration each time and dominated the click's wall time, so the walk takes one pass.
		private const int GwOwner = 4;
		private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

		private static Dictionary<int, IntPtr> EnumerateMainWindows()
		{
			Dictionary<int, IntPtr> map = new Dictionary<int, IntPtr>();
			EnumWindowsProc collect = delegate(IntPtr hwnd, IntPtr param)
			{
				try
				{
					// The BCL MainWindowHandle rule: the first unowned visible window of the process.
					if (GetWindow(hwnd, GwOwner) == IntPtr.Zero && IsWindowVisible(hwnd))
					{
						uint owner;
						GetWindowThreadProcessId(hwnd, out owner);
						if (owner != 0 && !map.ContainsKey((int)owner)) map[(int)owner] = hwnd;
					}
				}
				catch
				{
					// One unreadable window must not end the enumeration.
				}
				return true;
			};
			try { EnumWindows(collect, IntPtr.Zero); }
			catch { }
			GC.KeepAlive(collect);
			return map;
		}

		private static IntPtr MainWindowHandle(int pid, IDictionary<int, IntPtr> mainWindowOf)
		{
			IntPtr handle;
			if (pid > 0 && mainWindowOf.TryGetValue(pid, out handle)) return handle;
			return IntPtr.Zero;
		}

		// Window class name, or "" when it cannot be read.
		private static string WindowClass(IntPtr hwnd)
		{
			try
			{
				StringBuilder buffer = new StringBuilder(256);
				if (GetClassName(hwnd, buffer, buffer.Capacity) > 0) return buffer.ToString();
			}
			catch
			{
				// Unreadable: treat as no class.
			}
			return "";
		}

		// Window title, or "" when it cannot be read.
		private static string WindowTitle(IntPtr hwnd)
		{
			try
			{
				StringBuilder buffer = new StringBuilder(512);
				if (GetWindowText(hwnd, buffer, buffer.Capacity) > 0) return buffer.ToString();
			}
			catch
			{
				// Unreadable: treat as no title.
			}
			return "";
		}

		// Image name lower-cased, without the ".exe" suffix.
		private static string ProcessName(string exe)
		{
			if (string.IsNullOrEmpty(exe)) return "";
			string name = exe.ToLowerInvariant();
			if (name.EndsWith(".exe", StringComparison.Ordinal)) name = name.Substring(0, name.Length - 4);
			return name;
		}

		// One Toolhelp snapshot fills the pid->parent and pid->name maps; any failure leaves them
		// empty, and the walk then stops after the target.
		private static void SnapshotProcesses(Dictionary<int, int> parentOf, Dictionary<int, string> nameOf)
		{
			IntPtr snapshot = IntPtr.Zero;
			try
			{
				snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
				if (snapshot == IntPtr.Zero || snapshot == INVALID_HANDLE_VALUE) return;

				PROCESSENTRY32W entry = new PROCESSENTRY32W();
				entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
				if (!Process32FirstW(snapshot, ref entry)) return;
				do
				{
					int pid = entry.th32ProcessID;
					int parent = entry.th32ParentProcessID;
					if (pid > 0)
					{
						parentOf[pid] = parent;
						nameOf[pid] = ProcessName(entry.szExeFile);
					}
					entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
				}
				while (Process32NextW(snapshot, ref entry));
			}
			catch
			{
				// Snapshot unavailable: the walk stops after the target.
			}
			finally
			{
				if (snapshot != IntPtr.Zero && snapshot != INVALID_HANDLE_VALUE) CloseHandle(snapshot);
			}
		}

		private const uint TH32CS_SNAPPROCESS = 0x2;
		private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

		[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
		private struct PROCESSENTRY32W
		{
			public uint dwSize;
			public uint cntUsage;
			public int th32ProcessID;
			public IntPtr th32DefaultHeapID;
			public uint th32ModuleID;
			public uint cntThreads;
			public int th32ParentProcessID;
			public int pcPriClassBase;
			public uint dwFlags;
			[MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
			public string szExeFile;
		}

		[DllImport("kernel32.dll", SetLastError = true)]
		private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

		[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
		private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

		[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
		private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

		[DllImport("kernel32.dll", SetLastError = true)]
		private static extern bool CloseHandle(IntPtr hObject);

		[DllImport("kernel32.dll")]
		private static extern uint GetCurrentThreadId();

		[DllImport("user32.dll")]
		private static extern bool SetForegroundWindow(IntPtr hWnd);

		[DllImport("user32.dll")]
		private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

		[DllImport("user32.dll")]
		private static extern bool IsIconic(IntPtr hWnd);

		[DllImport("user32.dll")]
		private static extern bool BringWindowToTop(IntPtr hWnd);

		[DllImport("user32.dll")]
		private static extern IntPtr GetForegroundWindow();

		[DllImport("user32.dll")]
		private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

		[DllImport("user32.dll")]
		private static extern IntPtr GetWindow(IntPtr hWnd, int uCmd);

		[DllImport("user32.dll")]
		private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

		[DllImport("user32.dll")]
		private static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr processId);

		[DllImport("user32.dll")]
		private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

		[DllImport("user32.dll")]
		private static extern bool IsWindowVisible(IntPtr hWnd);

		[DllImport("user32.dll", CharSet = CharSet.Unicode)]
		private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

		[DllImport("user32.dll", CharSet = CharSet.Unicode)]
		private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
	}
}
