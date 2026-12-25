// Compiled on the fly by listen.ps1 with the C# 5 compiler that ships with Windows.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Linq;
using System.Runtime.InteropServices;
using System.Speech.Recognition;
using System.Threading;

namespace EyeconVoice
{
    public static class Listener
    {
        static readonly object OutputLock = new object();

        static void Print(string json)
        {
            lock (OutputLock) { Console.Out.WriteLine(json); Console.Out.Flush(); }
        }

        static void Error(string message) { Print("{\"type\":\"error\",\"message\":\"" + message + "\"}"); }

        static RecognizerInfo PickRecognizer()
        {
            var english = SpeechRecognitionEngine.InstalledRecognizers()
                .Where(r => r.Culture.TwoLetterISOLanguageName == "en").ToList();
            return english.FirstOrDefault(r => r.Culture.Name == "en-GB")
                ?? english.FirstOrDefault(r => r.Culture.Name == "en-US")
                ?? english.FirstOrDefault();
        }

        public static int Run(string[] phrases, string waveFile)
        {
            var info = PickRecognizer();
            if (info == null)
            {
                Error("Windows has no English speech recognition. Add it in Settings, Time and language, Speech.");
                return 2;
            }
            using (var engine = new SpeechRecognitionEngine(info))
            {
                var commands = new GrammarBuilder(new Choices(phrases.Where(p => p.Length > 0).ToArray()));
                commands.Culture = info.Culture;
                engine.LoadGrammar(new Grammar(commands) { Name = "commands" });
                // Soaks up ordinary talking, so it isn't forced into the nearest command.
                engine.LoadGrammar(new DictationGrammar { Name = "other" });
                engine.EndSilenceTimeout = TimeSpan.FromMilliseconds(250);
                engine.EndSilenceTimeoutAmbiguous = TimeSpan.FromMilliseconds(500);

                var finished = new ManualResetEvent(false);
                engine.SpeechRecognized += (s, e) =>
                {
                    if (e.Result.Grammar.Name != "commands") { return; }
                    double age = e.Result.Audio == null ? 0 : (DateTime.Now - e.Result.Audio.StartTime).TotalMilliseconds;
                    if (waveFile.Length > 0 || age < 0 || age > 15000) { age = 0; }
                    Print(string.Format(CultureInfo.InvariantCulture,
                        "{{\"type\":\"heard\",\"text\":\"{0}\",\"confidence\":{1:0.000},\"ageMs\":{2:0}}}",
                        e.Result.Text, e.Result.Confidence, age));
                };
                engine.RecognizeCompleted += (s, e) => finished.Set();

                if (waveFile.Length > 0)
                {
                    engine.SetInputToWaveFile(waveFile);
                    engine.RecognizeAsync(RecognizeMode.Multiple);
                    finished.WaitOne();
                    return 0;
                }

                try { engine.SetInputToDefaultAudioDevice(); }
                catch (InvalidOperationException)
                {
                    Error("No microphone found. Plug one in and make it the default in Windows sound settings.");
                    return 3;
                }
                int lastLevel = -1;
                engine.AudioLevelUpdated += (s, e) =>
                {
                    if (e.AudioLevel == lastLevel) { return; }
                    lastLevel = e.AudioLevel;
                    Print("{\"type\":\"level\",\"value\":" + e.AudioLevel + "}");
                };
                engine.RecognizeAsync(RecognizeMode.Multiple);
                Print("{\"type\":\"ready\"}");

                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    if (line.StartsWith("KEYS ")) { Keys.Press(line.Substring(5).Trim()); }
                }
                engine.RecognizeAsyncCancel();
                return 0;
            }
        }

        static class Keys
        {
            [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
            [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
            [DllImport("user32.dll")] static extern short VkKeyScan(char c);
            [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint mapType);
            [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);

            static readonly Dictionary<string, byte> Named = new Dictionary<string, byte>
            {
                { "ctrl", 0x11 }, { "shift", 0x10 }, { "alt", 0x12 }, { "enter", 0x0D }, { "delete", 0x2E }
            };

            static bool PremiereInFront()
            {
                uint id;
                GetWindowThreadProcessId(GetForegroundWindow(), out id);
                try { return Process.GetProcessById((int)id).ProcessName.StartsWith("Adobe Premiere Pro", StringComparison.OrdinalIgnoreCase); }
                catch (ArgumentException) { return false; }
            }

            static void Send(byte key, bool up)
            {
                uint flags = (key == 0x2E ? 1u : 0u) | (up ? 2u : 0u);   // Delete is an extended key
                keybd_event(key, (byte)MapVirtualKey(key, 0), flags, UIntPtr.Zero);
            }

            public static void Press(string combo)
            {
                if (!PremiereInFront()) { Error("Click your Premiere timeline, then say it again."); return; }
                var keys = new List<byte>();
                foreach (var part in combo.Split('+'))
                {
                    byte key;
                    if (!Named.TryGetValue(part, out key)) { key = (byte)(VkKeyScan(part[0]) & 0xFF); }
                    keys.Add(key);
                }
                foreach (var k in keys) { Send(k, false); }
                keys.Reverse();
                foreach (var k in keys) { Send(k, true); }
            }
        }
    }
}
