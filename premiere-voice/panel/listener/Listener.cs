// Compiled on the fly by listen.ps1 with the C# 5 compiler that ships with Windows.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Speech.Recognition;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace EyeconVoice
{
    public static class Listener
    {
        static readonly object OutputLock = new object();
        static string outputFile = "";

        static void Print(string json)
        {
            lock (OutputLock)
            {
                if (outputFile.Length == 0) { Console.Out.WriteLine(json); Console.Out.Flush(); return; }
                try
                {
                    // Open, not create: the file disappearing means "stop".
                    using (var file = new FileStream(outputFile, FileMode.Open, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete))
                    {
                        file.Seek(0, SeekOrigin.End);
                        var bytes = Encoding.UTF8.GetBytes(json + "\n");
                        file.Write(bytes, 0, bytes.Length);
                    }
                }
                catch (IOException) { }
            }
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

        // Set from stdin: treat whatever is said next as a sentence, without the wake word.
        static volatile bool sentenceNext;

        static string WavBase64(RecognizedAudio audio)
        {
            using (var stream = new MemoryStream())
            {
                audio.WriteToWaveStream(stream);
                return Convert.ToBase64String(stream.ToArray());
            }
        }

        static bool StartsWithWakeWord(string text)
        {
            return Regex.IsMatch(text, @"^(hey |ok |okay )?premi(ere|er|eres|ers)\b", RegexOptions.IgnoreCase);
        }

        // "next" is a phrase; "up|down*10" is any of those words, said one to ten times in a row.
        static GrammarBuilder ToGrammar(string[] phrases)
        {
            var choices = new Choices();
            foreach (var phrase in phrases.Where(p => p.Trim().Length > 0))
            {
                int star = phrase.IndexOf('*');
                if (star < 0) { choices.Add(phrase.Trim()); continue; }
                choices.Add(new GrammarBuilder(new Choices(phrase.Substring(0, star).Split('|')), 1, int.Parse(phrase.Substring(star + 1))));
            }
            return new GrammarBuilder(choices);
        }

        // The same phrases as a pattern, to recognise them in free dictation too.
        static Regex ToPattern(string[] phrases)
        {
            var parts = phrases.Where(p => p.Trim().Length > 0).Select(p =>
            {
                int star = p.IndexOf('*');
                if (star < 0) { return Regex.Escape(p.Trim()); }
                string word = "(" + p.Substring(0, star) + ")";
                return word + "( " + word + "){0," + (int.Parse(p.Substring(star + 1)) - 1) + "}";
            });
            return new Regex("^(" + string.Join("|", parts) + ")$");
        }

        // How sure Windows must be before a command is acted on. A command has already beaten free dictation to
        // get here, so for longer phrases that is nearly enough: Rupon's voice gets the right words at under
        // 0.35. Short words like "up" are easier to hear by mistake, so they need more. Repeats count once.
        static float SureFrom(string text)
        {
            int letters = Plain(text).Split(' ').Distinct().Sum(word => word.Length);
            return letters >= 8 ? 0.1f : 0.3f;
        }

        static void SayStopped()
        {
            Subtitles.Show("Not listening", Subtitles.NotUnderstood);
            Thread.Sleep(1500);
        }

        static string Plain(string text)
        {
            return Regex.Replace(Regex.Replace(text.ToLowerInvariant(), "[^a-z ]", " "), " +", " ").Trim();
        }

        // With outFile, events go to that file and listening ends when it is deleted or whileRunning's program closes.
        public static int Run(string[] phrases, string waveFile, string outFile, string whileRunning)
        {
            outputFile = outFile;
            var info = PickRecognizer();
            if (info == null)
            {
                Error("Windows has no English speech recognition. Add it in Settings, Time and language, Speech.");
                return 2;
            }
            using (var engine = new SpeechRecognitionEngine(info))
            {
                var commands = ToGrammar(phrases);
                commands.Culture = info.Culture;
                engine.LoadGrammar(new Grammar(commands) { Name = "commands" });
                // "Premiere, <anything>": the panel sends the recording off to be understood.
                bool sentences = outFile.Length == 0;
                var pattern = ToPattern(phrases);
                if (sentences)
                {
                    var sentence = new GrammarBuilder("premiere");
                    sentence.AppendDictation();
                    sentence.Culture = info.Culture;
                    engine.LoadGrammar(new Grammar(sentence) { Name = "sentence" });
                }
                // Soaks up ordinary talking, so it isn't forced into the nearest command.
                engine.LoadGrammar(new DictationGrammar { Name = "other" });
                engine.EndSilenceTimeout = TimeSpan.FromMilliseconds(250);
                engine.EndSilenceTimeoutAmbiguous = TimeSpan.FromMilliseconds(sentences ? 900 : 350);

                var finished = new ManualResetEvent(false);
                engine.SpeechRecognized += (s, e) =>
                {
                    bool isCommand = e.Result.Grammar.Name == "commands";
                    bool isSentence = !isCommand && sentences && (sentenceNext || e.Result.Grammar.Name == "sentence" || StartsWithWakeWord(e.Result.Text));
                    string text = e.Result.Text;
                    float confidence = e.Result.Confidence;
                    if (!isCommand && !isSentence && pattern.IsMatch(Plain(text)))
                    {
                        // Dictation can beat the command list to a phrase. Landing on exactly those words,
                        // out of everything that could have been said, is good evidence by itself.
                        isCommand = true;
                        text = Plain(text);
                        confidence = Math.Max(confidence, SureFrom(text));
                    }
                    bool accepted = isSentence || (isCommand && confidence >= SureFrom(text));
                    Subtitles.Show(isCommand && !accepted ? text + "?  Say it again" : text,
                        accepted ? Subtitles.Accepted : Subtitles.NotUnderstood);
                    if (!accepted && !isCommand) { return; }
                    double age = e.Result.Audio == null ? 0 : (DateTime.Now - e.Result.Audio.StartTime).TotalMilliseconds;
                    if (waveFile.Length > 0 || age < 0 || age > 15000) { age = 0; }
                    if (isSentence)
                    {
                        if (e.Result.Audio == null) { return; }
                        sentenceNext = false;
                        Print(string.Format(CultureInfo.InvariantCulture, "{{\"type\":\"sentence\",\"ageMs\":{0:0},\"audio\":\"{1}\"}}",
                            age, WavBase64(e.Result.Audio)));
                        return;
                    }
                    Print(string.Format(CultureInfo.InvariantCulture,
                        "{{\"type\":\"{3}\",\"text\":\"{0}\",\"confidence\":{1:0.000},\"ageMs\":{2:0}}}",
                        text, confidence, age, accepted ? "heard" : "unsure"));   // "unsure" is only there to look back at
                };
                engine.SpeechHypothesized += (s, e) => Subtitles.Show(e.Result.Text, Subtitles.Hearing);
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
                Subtitles.Start();
                Subtitles.Show("Listening", Subtitles.Accepted);
                if (!sentences)
                {
                    engine.RecognizeAsync(RecognizeMode.Multiple);
                    Print("{\"type\":\"ready\"}");
                    while (File.Exists(outFile) && Process.GetProcessesByName(whileRunning).Length > 0) { Thread.Sleep(300); }
                    engine.RecognizeAsyncCancel();
                    SayStopped();
                    return 0;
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
                    if (line.StartsWith("KEYS ")) { Print("{\"type\":\"keys\",\"ok\":" + (Keys.Press(line.Substring(5).Trim()) ? "true" : "false") + "}"); }
                    if (line == "SENTENCE") { sentenceNext = true; }
                }
                engine.RecognizeAsyncCancel();
                SayStopped();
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

            public static bool Press(string combo)
            {
                if (!PremiereInFront()) { return false; }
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
                return true;
            }
        }
    }
}
