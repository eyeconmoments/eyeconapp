// Compiled on the fly by listen.ps1 with the C# 5 compiler that ships with Windows.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Speech.AudioFormat;
using System.Speech.Recognition;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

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

        static byte[] Wav(RecognizedAudio audio)
        {
            using (var stream = new MemoryStream())
            {
                audio.WriteToWaveStream(stream);
                return stream.ToArray();
            }
        }

        static bool StartsWithWakeWord(string text)
        {
            return Regex.IsMatch(text, @"^(hey |ok |okay )?premi(ere|er|eres|ers)\b", RegexOptions.IgnoreCase);
        }

        // Whether free speech is asking for an edit, going by how it starts: "can you make this a bit warmer". Other
        // talk is ignored, so it is never sent anywhere.
        public static bool IsRequest(string text)
        {
            string plain = Regex.Replace(Plain(text), "^((so|ok|okay|now|right|um|uh|and|then|hey|please|just|actually|maybe|can you|could you|would you|will you|can we|could we|lets|let s|i want you to|i want to|i d like you to|i d like to|i would like you to|i would like to|i need you to|i need to) )+", "");
            return Words(plain).Length >= 3 && Regex.IsMatch(plain,
                "^(make|move|turn|bring|give|lift|raise|lower|reduce|increase|warm|cool|brighten|darken|copy|select|show me|rate|flag|mark|cull|fix|crop|straighten|reset|remove|get rid|cut|split|delete|trim|put|add|zoom|shift|slide|push|pull|centre|center|fade|mute|sort|pick out|choose) ");
        }

        // "next" is a phrase; "up|down*10" is any of those words, said one to ten times in a row, or "up five times".
        static GrammarBuilder ToGrammar(string[] phrases)
        {
            var choices = new Choices();
            foreach (var phrase in phrases.Where(p => p.Trim().Length > 0))
            {
                int star = phrase.IndexOf('*');
                if (star < 0) { choices.Add(phrase.Trim()); continue; }
                var words = new Choices(phrase.Substring(0, star).Split('|'));
                int most = int.Parse(phrase.Substring(star + 1));
                choices.Add(new GrammarBuilder(words, 1, most));
                var times = new GrammarBuilder(words);
                times.Append(new Choices(Numbers.Skip(1).Take(most).ToArray()));
                times.Append(new Choices("times", "time"));
                choices.Add(times);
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

        // "plus 5 times" written out as "plus plus plus plus plus", so it is a command like any other and the AI isn't
        // needed. Also "+5 times", "minus 3x", "plus times 4" and "plus for times". More times than the phrase list allows is left alone.
        static string WriteOut(string text)
        {
            // One command, so that its "and" doesn't split it in two.
            text = Regex.Replace(text, @"\b(temp(erature)? and exposure|exposure and temp(erature)?)( (mode|settings?))?\b", "temperature exposure", RegexOptions.IgnoreCase);
            // "Drop contrast" is that slider and then "drop", not the other way round.
            string sliders = string.Join("|", allPhrasesAsGiven.Where(p => p.StartsWith("activate ")).Select(p => p.Substring(9)));
            if (sliders.Length > 0) { text = Regex.Replace(text, @"\bdrop (" + sliders + @")\b", "$1 drop", RegexOptions.IgnoreCase); }
            string number = @"\d+|to|too|for|won|" + string.Join("|", Numbers);
            foreach (string phrase in allPhrasesAsGiven.Where(p => p.Contains("*")))
            {
                string[] words = phrase.Split('*')[0].Split('|');
                int most = int.Parse(phrase.Split('*')[1]);
                string signs = (words.Contains("plus") ? @"|\+" : "") + (words.Contains("minus") ? @"|[-\u2212\u2013]" : "");
                text = Regex.Replace(text, @"(?<!\w)(" + string.Join("|", words) + signs + @")(?<=\W|\b)[\s,.]*(?:(?<n>" + number + @")[\s-]*(?:more )?(?:times|time|x)|(?:times |time |x ?)(?<n>" + number + @"))\b", m =>
                {
                    string word = m.Groups[1].Value.ToLowerInvariant(), said = Plain(m.Groups["n"].Value), other;
                    if (SoundsLike.TryGetValue(said, out other)) { said = other; }
                    int count = Array.IndexOf(Numbers, said);
                    if (count < 1 || count > most) { return m.Value; }
                    if (!words.Contains(word)) { word = word == "+" ? "plus" : "minus"; }
                    return string.Join(" ", Enumerable.Repeat(word, count));
                }, RegexOptions.IgnoreCase);
            }
            return text;
        }

        // Without Whisper: how sure Windows must be before a command is acted on. A command has already beaten
        // free dictation to get here, so for longer phrases that is nearly enough: Rupon's voice gets the right
        // words at under 0.35. Short words like "up" are easier to hear by mistake. Repeats count once.
        static float SureFrom(string text)
        {
            int letters = Words(text).Distinct().Sum(word => word.Length);
            return letters >= 8 ? 0.1f : 0.3f;
        }

        // At or above this Windows is trusted by itself, which is instant. Below it Whisper decides. Only used
        // when Google can't be asked. Longer phrases are hard to hear by mistake.
        static float CertainFrom(string text)
        {
            if (IsRepeat(text)) { return SureFrom(text); }
            return Words(text).Distinct().Sum(word => word.Length) >= 8 ? 0.5f : 0.7f;
        }

        static readonly string[] Numbers = ("zero one two three four five six seven eight nine ten eleven twelve thirteen " +
            "fourteen fifteen sixteen seventeen eighteen nineteen twenty").Split(' ');

        // Lower case, no punctuation, and "5" as "five".
        static string Plain(string text)
        {
            text = Regex.Replace(text.ToLowerInvariant(), "[0-9]+", m =>
            {
                int n;
                if (!int.TryParse(m.Value, out n)) { return m.Value; }
                if (n <= 20) { return Numbers[n]; }
                return n == 30 ? "thirty" : n == 40 ? "forty" : n == 50 ? "fifty" : m.Value;
            });
            return Regex.Replace(Regex.Replace(text, "[^a-z0-9 ]", " "), " +", " ").Trim();
        }

        static string[] Words(string text) { return Plain(text).Split(' '); }

        // How many letters differ.
        static int Distance(string a, string b)
        {
            var row = Enumerable.Range(0, b.Length + 1).ToArray();
            for (int i = 1; i <= a.Length; i++)
            {
                int corner = row[0];
                row[0] = i;
                for (int k = 1; k <= b.Length; k++)
                {
                    int next = Math.Min(Math.Min(row[k], row[k - 1]) + 1, corner + (a[i - 1] == b[k - 1] ? 0 : 1));
                    corner = row[k];
                    row[k] = next;
                }
            }
            return row[b.Length];
        }

        static string[] allPhrases;   // written out in full, except "up up up" and the like

        // Whole commands Whisper writes as another word that sounds the same.
        static readonly Dictionary<string, string> SoundsLike = new Dictionary<string, string>
        {
            { "to", "two" }, { "too", "two" }, { "for", "four" }, { "won", "one" }, { "tent", "tint" }, { "necks", "next" }, { "text", "next" },
            { "white", "whites" }, { "black", "blacks" }, { "straight", "straighten" }, { "straight in", "straighten" }, { "order", "auto" }
        };

        // Different ways of saying the same thing, made the same: "cull those photos please", "call the images".
        static string Tidy(string plain)
        {
            plain = Regex.Replace(plain, "^((ok|okay|now|right|um|uh|and|please|just|can you|could you|lets|let s) )+| (please|now|for me)$", "");
            plain = Regex.Replace(plain, " (photo|photos|photograph|photographs|image|images|picture|pics|shots|ones)\\b", " pictures");
            plain = Regex.Replace(plain, " (the|those|them|this|all these|all the|all of these|all of the|my)\\b", " these");
            plain = Regex.Replace(plain, "^(call|cool|coal|cole|kill|curl|cold|color|colour|pull) (?=(these )?pictures)", "cull ");
            plain = Regex.Replace(plain, "^(go to )?(these )?(next|previous) pictures$", "$3");
            plain = Regex.Replace(plain, "^select (these )?(first|next|previous) (\\w+)( pictures)?$", "select $2 $3");
            // "Same as previous", "same as the last picture".
            plain = Regex.Replace(plain, "^((do|make it|apply) )?(these )?same (edit )?(as|is) (these )?((previous|last)( (one|pictures|edit|edits))?|((one|pictures) )?before)$", "same again");
            return Regex.Replace(plain, "^cull pictures", "cull these pictures");
        }

        // The command that was meant, allowing for other words for it and a letter or two misheard ("high lights",
        // "shadow"). Null if none.
        public static string Meant(string plain)
        {
            string other;
            plain = WriteOut(plain);
            if (SoundsLike.TryGetValue(plain, out other) && pattern.IsMatch(other)) { return other; }
            if (pattern.IsMatch(plain)) { return plain; }
            string tidy = Tidy(plain);
            if (pattern.IsMatch(tidy)) { return tidy; }
            string joined = tidy.Replace(" ", "");
            string best = null;
            int bestDistance = int.MaxValue;
            bool tie = false;
            foreach (string phrase in allPhrases)
            {
                string target = Tidy(phrase).Replace(" ", "");
                if (target.Length < 6 || Math.Abs(target.Length - joined.Length) > target.Length / 5) { continue; }
                int distance = Distance(joined, target);
                if (distance > target.Length / 5 || distance > bestDistance) { continue; }
                if (distance == bestDistance && Tidy(phrase) == Tidy(best)) { continue; }   // same thing in other words
                tie = distance == bestDistance;   // "select next five" or "select next nine"? Better to ask again.
                best = phrase;
                bestDistance = distance;
            }
            return tie ? null : best;
        }

        class Heard
        {
            public string Text;
            public float Confidence;
            public string Grammar;
            public RecognizedAudio Audio;
            public byte[] Wav;
            public Turn Turn;     // being sent to Google while it was spoken
            public Task<Assistant.Hearing> Google;
            public bool Forced;   // the "Say a whole sentence" button was pressed
        }

        static Regex pattern;
        static Whisper whisper;            // about a quarter of a second a phrase
        static volatile Whisper careful;   // much the better listener, on a graphics card: up to a second on battery
        static DateTime carefulFrom;       // rested until then, after being too slow

        // What Whisper makes of it. The careful one is only asked when the quick one hasn't clearly heard a command.
        static string Transcribe(byte[] wav, string windowsGuess, bool busy)
        {
            string quick = whisper.Hear(wav, 10);
            if (quick == null) { return null; }
            string plain = Plain(quick);
            if (plain.Length == 0 && windowsGuess == null) { return quick; }
            bool clear = pattern.IsMatch(plain) && (windowsGuess == null || Words(windowsGuess).Distinct().SequenceEqual(Words(plain).Distinct()));
            if (clear || careful == null || busy || DateTime.Now < carefulFrom || (sentences && StartsWithWakeWord(quick)) || IsRequest(quick)) { return quick; }
            string better = careful.Hear(wav, 3);
            if (better == null) { carefulFrom = DateTime.Now.AddSeconds(30); }
            return string.IsNullOrEmpty(better) ? quick : better;
        }

        static readonly TimeSpan Conversation = TimeSpan.FromSeconds(15);   // longer than any command
        static DateTime googleFrom;   // rested until then, after a problem: no internet, or the free limit is used up

        // Asked as soon as a phrase ends, so that quick phrases one after another don't wait for each other.
        // Null if Google can't be asked, so the engines on this PC have to do.
        static Assistant.Hearing AskGoogle(Heard h)
        {
            if (!GoogleReady || h.Audio == null || h.Forced || h.Audio.Duration > Conversation) { return null; }
            string windows = Plain(h.Text);
            var clock = Stopwatch.StartNew();
            try
            {
                h.Wav = Wav(h.Audio);
                string live = h.Turn != null ? h.Turn.Answer.Result : h.Audio.Format.SamplesPerSecond == 16000 ? HearLive(h) : null;
                if (live == null && h.Grammar == "none" && LiveEar.Trouble != LiveEar.MadeUpText) { live = ""; }   // a noise, most likely
                if (live == "" && h.Grammar == "commands" && h.Confidence >= CertainFrom(windows)) { live = null; }
                GetReady();   // a new line, if that was the end of this one
                if (live != null) { Note("live", live, windows, clock.ElapsedMilliseconds); }
                if (live != null) { return new Assistant.Hearing { Words = live, Kind = "", Command = "" }; }
                var heard = Assistant.Listen(h.Wav, wakeWordOnly ? allPhrasesAsGiven : allPhrasesAsGiven.Where(p => !p.StartsWith("premiere ")).ToArray());
                if (LiveEar.MadeUp(heard.Words, h.Audio.Duration.TotalSeconds)) { heard = new Assistant.Hearing { Words = "", Kind = "", Command = "" }; }
                // Only to look back at. The Lightroom file is deleted when voice control closes.
                Note("google", heard.Kind + ": " + heard.Words + (heard.Command.Length == 0 ? "" : " = " + heard.Command), windows, clock.ElapsedMilliseconds);
                return heard;
            }
            catch (Exception e)   // whatever it is, the PC's own engines take over
            {
                // Busy passes quickly; having no internet or no free use left doesn't.
                googleFrom = DateTime.Now.AddSeconds(e.Message.Contains("(5") ? 2 : 30);
                Note("googleProblem", e.Message, windows, clock.ElapsedMilliseconds);
                return null;
            }
        }

        // ---- the open line to Google
        static readonly object EarGate = new object();
        static LiveEar ear;
        static DateTime earFrom;   // not tried again until then, after it wouldn't open

        static LiveEar OpenEar()
        {
            lock (EarGate)
            {
                if (ear != null && !ear.Usable) { ear.Dispose(); ear = null; }
                if (ear == null && DateTime.Now >= earFrom)
                {
                    ear = LiveEar.Open(Assistant.Key(), Vocabulary(allPhrasesAsGiven), 3000);
                    if (ear == null) { earFrom = DateTime.Now.AddSeconds(20); Note("liveProblem", LiveEar.Trouble, "", 0); }
                }
                return ear;
            }
        }

        static void CloseEar()
        {
            lock (EarGate) { if (ear != null) { ear.Dispose(); ear = null; } }
        }

        // Opening takes about as long as saying something, so it is done while the person is still speaking.
        static void GetReady()
        {
            if (!GoogleReady) { return; }
            Assistant.GetReady();
            if (ear == null || !ear.Usable) { Task.Run(() => { try { OpenEar(); } catch (Exception) { } }); }   // the phrase itself reports any problem
        }

        const int AnswerMs = 2000;

        // Null if the line isn't working.
        static string HearLive(Heard h)
        {
            lock (EarGate)
            {
                var line = OpenEar();
                if (line == null) { return null; }
                int start = SoundStart(h.Wav);
                line.Begin();
                line.Sound(h.Wav, start, h.Wav.Length - start);
                string text = line.End(AnswerMs, 1500, soFar => SameCommand(soFar, h));
                if (text == null) { Note("liveProblem", LiveEar.Trouble, "", 0); }
                return text;
            }
        }

        // Google's unfinished words and Windows' guess are the same command, so there is nothing left to wait for.
        static bool SameCommand(string soFar, Heard h)
        {
            return h != null && h.Grammar == "commands" && Meant(Plain(soFar)) == Plain(h.Text);
        }

        // One phrase, sent while it is spoken. Windows says when it begins and ends.
        class Turn
        {
            public Task<string> Answer;
            long end = -1;
            volatile Heard heard;

            public static Turn Start(ISoundSource source, long from, Task before)
            {
                var turn = new Turn();
                turn.Answer = Task.Run(() =>
                {
                    if (before != null) { before.Wait(); }
                    lock (EarGate)
                    {
                        try
                        {
                            var line = OpenEar();
                            if (line == null) { return null; }
                            line.Hearing = text => Subtitles.Show(text, Subtitles.Hearing);
                            string words = line.Follow(source, from, () => Interlocked.Read(ref turn.end), AnswerMs, soFar => SameCommand(soFar, turn.heard));
                            line.Hearing = text => { };
                            if (words == null) { Note("liveProblem", LiveEar.Trouble, "", 0); }
                            return words;
                        }
                        catch (Exception e) { Note("liveProblem", e.GetBaseException().Message, "", 0); return null; }
                    }
                });
                return turn;
            }

            public void Stop(long position, Heard h)
            {
                heard = h;
                Interlocked.Exchange(ref end, position);
            }
        }

        // Past the header of a .wav, which isn't always the same length.
        static int SoundStart(byte[] wav)
        {
            for (int i = 12; i + 8 < wav.Length; i += 8 + BitConverter.ToInt32(wav, i + 4))
            {
                if (Encoding.ASCII.GetString(wav, i, 4) == "data") { return i + 8; }
            }
            return 44;
        }

        static string[] Vocabulary(string[] phrases)
        {
            return phrases.Where(p => !Regex.IsMatch(p, "^(premiere|activate) | stars?$|^select (first|next|previous) (?!ten$|three$)|^(back|forward) (?!ten |one )"))
                .SelectMany(p => p.Split('*')[0].Split('|')).Distinct().Take(100).ToArray();
        }

        static bool GoogleReady { get { return Assistant.HasKey && DateTime.Now >= googleFrom; } }

        static void Act(Heard h, Assistant.Hearing heard)
        {
            string words = heard.Words;
            if (words.Length == 0) { return; }
            if (DateTime.Now < answerUntil && !Plain(words).EndsWith("stop listening")) { Request(h, words); return; }
            var commands = heard.Kind == "command" ? AllMeant(heard.Command) : AllMeant(words);
            if (commands.Count > 0)
            {
                foreach (string command in commands)
                {
                    Report(h, command, true, false, true);
                    if (!sentences) { Editor.Did(command); }
                }
                if (commands.Count > 1) { Subtitles.Show(string.Join(", ", commands), Subtitles.Accepted); }
                return;
            }
            bool request = wakeWordOnly ? StartsWithWakeWord(words) : IsRequest(words) || heard.Kind == "request" || StartsWithWakeWord(words);
            // The AI can tell whether it is being spoken to, but a single stray word is nobody's request.
            if (request || (!wakeWordOnly && Words(Plain(words)).Length > 1 && Words(Plain(words)).Length <= 25)) { Request(h, words); return; }
            Subtitles.Show("\"" + words + "\" isn't a command", Subtitles.NotUnderstood);
        }

        // Something for the AI. In Premiere the panel does the asking.
        static void Request(Heard h, string words)
        {
            if (!sentences) { Think(words); return; }
            answerUntil = DateTime.MinValue;
            Subtitles.Show(words + "  (on it...)", Subtitles.Hearing);
            Print(string.Format(CultureInfo.InvariantCulture, "{{\"type\":\"sentence\",\"ageMs\":{0:0},\"text\":\"{1}\"}}",
                Age(h), Regex.Replace(words, "[^\\w .,:=()'?%+-]+", " ")));
        }

        // How long ago it was said, so that a cut lands where the playhead was then.
        static double Age(Heard h)
        {
            double age = h.Audio == null || !live ? 0 : (DateTime.Now - h.Audio.StartTime).TotalMilliseconds;
            return age < 0 || age > 15000 ? 0 : age;
        }

        // The commands in what was said, in order: "exposure, plus plus", "select the first three photos. Next image."
        // None if any of it is something else.
        public static List<string> AllMeant(string text)
        {
            text = WriteOut(text);
            string whole = Meant(Plain(text));
            if (whole != null) { return new List<string> { whole }; }
            var all = new List<string>();
            foreach (string part in Regex.Split(text, @"[.,;!?]+|\b(?:and then|then|and)\b", RegexOptions.IgnoreCase))
            {
                string plain = Plain(part);
                if (plain.Length == 0 || Regex.IsMatch(plain, "^(sorry|no|oh|ok|okay|yes|yeah|um|uh|please|right|now|actually)$")) { continue; }
                string one = Meant(plain);
                var run = one != null ? new List<string> { one } : Run(Words(plain));
                if (run == null) { return new List<string>(); }
                all.AddRange(run);
            }
            return all.Count <= 12 ? all : new List<string>();
        }

        // Commands said without a pause, "temperature plus plus". Null if the words aren't all commands.
        static List<string> Run(string[] words)
        {
            var from = new List<string>[words.Length + 1];
            from[words.Length] = new List<string>();
            for (int i = words.Length - 1; i >= 0; i--)
            {
                for (int length = Math.Min(10, words.Length - i); length > 0; length--)
                {
                    string piece = string.Join(" ", words.Skip(i).Take(length));
                    if (from[i + length] == null || !pattern.IsMatch(piece)) { continue; }
                    if (from[i] == null || from[i].Count > from[i + length].Count + 1) { from[i] = new[] { piece }.Concat(from[i + length]).ToList(); }
                }
            }
            return from[0];
        }

        static void Note(string type, string text, string windows, long ms)
        {
            if (!sentences) { Print("{\"type\":\"" + type + "\",\"text\":\"" + Regex.Replace(text, "[^\\w .,:=()']+", " ") + "\",\"windows\":\"" + windows + "\",\"ms\":" + ms + "}"); }
        }

        static bool sentences;
        static bool live;                  // a microphone, not a recording
        static bool wakeWordOnly;          // the panel's "needs Premiere first" setting
        static string[] allPhrasesAsGiven;

        // "up up up": hardly ever said by accident, and Windows counts them better than Whisper.
        static bool IsRepeat(string text)
        {
            var words = Words(text);
            return words.Length > 1 && words.All(w => w == words[0]);
        }

        // Decides what was said and passes it on. Runs on one thread, so phrases are acted on in the order spoken.
        static void Decide(Heard h, bool busy)
        {
            if (h.Audio != null && !h.Forced && h.Audio.Duration > Conversation) { return; }
            var heard = h.Google.Result;
            if (heard != null) { Act(h, heard); return; }

            // No internet, or no key: what this PC makes of it.
            string text = h.Text;
            bool command = h.Grammar == "commands";
            bool sentence = !command && sentences && (h.Forced || h.Grammar == "sentence" || StartsWithWakeWord(text));
            bool accepted;

            bool certain = h.Audio == null || h.Forced || (command && h.Confidence >= CertainFrom(text));
            if (!certain && whisper != null)
            {
                var clip = h.Audio.Duration > TimeSpan.FromSeconds(10) ? h.Audio.GetRange(TimeSpan.Zero, TimeSpan.FromSeconds(10)) : h.Audio;
                string better = Transcribe(Wav(clip), command ? text : null, busy);
                if (better != null)
                {
                    string plain = Plain(better);
                    if (plain.Length == 0) { return; }   // a cough, a bump, music
                    string meant = Meant(plain);
                    bool match = meant != null;
                    if (match) { plain = meant; }
                    if (command && match && Words(text).Distinct().SequenceEqual(Words(plain).Distinct()))
                    {
                        // Same words. Either can get carried away with "up up up", so take the shorter.
                        if (Words(plain).Length < Words(text).Length) { text = plain; }
                    }
                    else if (match)
                    {
                        // Whisper gets carried away with "up up up", so never act more times than Windows heard words.
                        if (IsRepeat(Plain(better)) && text.Length > 0)
                        {
                            var words = Words(plain);
                            plain = string.Join(" ", words.Take(Math.Min(words.Length, Words(text).Length)));
                        }
                        command = true;
                        text = plain;
                    }
                    else if (command && h.Confidence >= SureFrom(text) && Distance(plain, Plain(text)) <= text.Length / 4)
                    {
                        // "Tent" for "tint": one engine nearly there and the other exactly there.
                    }
                    else
                    {
                        command = false;
                        text = better;
                        // Only to look back at. The file is deleted when voice control closes.
                        if (!sentences) { Print("{\"type\":\"other\",\"text\":\"" + plain + "\",\"windows\":\"" + Plain(h.Text) + "\"}"); }
                    }
                    sentence = !command && sentences && (StartsWithWakeWord(better) || (!wakeWordOnly && IsRequest(better)));
                    Report(h, text, command, sentence, command || sentence);
                    return;
                }
            }

            if (!command && !sentence && pattern.IsMatch(Plain(text)))
            {
                // Dictation can beat the command list to a phrase. Landing on exactly those words, out of
                // everything that could have been said, is good evidence by itself.
                command = accepted = true;
                text = Plain(text);
            }
            else { accepted = sentence || (command && h.Confidence >= SureFrom(text)); }
            Report(h, text, command, sentence, accepted);
        }

        // ---- the AI editor (Lightroom). It works in the background, one request after another, so commands said in
        // the meantime are still done at once.
        static readonly object ThinkGate = new object();
        static Task thinking = Task.FromResult(0);
        static DateTime answerUntil;   // it has asked something, so whatever is said until then is for it

        static void Think(string words)
        {
            answerUntil = DateTime.MinValue;
            Subtitles.Show(words + "  (on it...)", Subtitles.Hearing);
            lock (ThinkGate) { thinking = thinking.ContinueWith(_ => ThinkNow(words)); }
        }

        static void ThinkNow(string words)
        {
            var clock = Stopwatch.StartNew();
            try
            {
                byte[] picture;
                string screen = Look(out picture);
                var plan = Editor.Think(words, screen, picture, allPhrasesAsGiven, pattern);
                Note("ai", !plan.ForYou ? "not for me" : string.Join("; ", plan.Steps) + ". " + plan.Say + " " + plan.Question, "", clock.ElapsedMilliseconds);
                foreach (string step in plan.Steps) { Print("{\"type\":\"step\",\"text\":\"" + step + "\"}"); }
                if (plan.Question.Length > 0) { AskThem(plan.Question); }
                else if (plan.ForYou) { Subtitles.Show(plan.Say.Length > 0 ? plan.Say : "Done", plan.Steps.Count > 0 ? Subtitles.Accepted : Subtitles.NotUnderstood, 5000); }
            }
            catch (Exception e)   // a request that fails mustn't take the listening down with it
            {
                Note("aiProblem", e.GetBaseException().Message, "", clock.ElapsedMilliseconds);
                Subtitles.Show(e is Assistant.Problem ? e.Message : "That went wrong, please say it again", Subtitles.NotUnderstood, 5000);
            }
        }

        static void AskThem(string question)
        {
            Subtitles.Show(question, Subtitles.Hearing, 12000);
            var until = DateTime.Now.AddSeconds(30);
            answerUntil = until;   // they may answer before it has finished asking
            Speak(question);
            if (answerUntil == until) { answerUntil = DateTime.Now.AddSeconds(15); }
        }

        // Asks the plugin what is on screen. If it is busy, the AI has to do without.
        static string Look(out byte[] picture)
        {
            picture = null;
            string words = outputFile + ".look.txt", jpeg = outputFile + ".look.jpg";
            File.Delete(words);
            File.Delete(jpeg);
            Print("{\"type\":\"look\"}");
            for (int i = 0; i < 80; i++)
            {
                Thread.Sleep(50);
                try
                {
                    string text = File.Exists(words) ? File.ReadAllText(words) : "";
                    if (!text.EndsWith("\nend")) { continue; }
                    File.Delete(words);
                    if (File.Exists(jpeg)) { picture = File.ReadAllBytes(jpeg); File.Delete(jpeg); }
                    return text.Substring(0, text.Length - 4);
                }
                catch (IOException) { }   // still being written
            }
            return "Screen: unknown, Lightroom is busy";
        }

        static System.Speech.Synthesis.SpeechSynthesizer voice;
        static volatile bool speaking;

        static void Speak(string text)
        {
            try
            {
                if (voice == null)
                {
                    voice = new System.Speech.Synthesis.SpeechSynthesizer();
                    voice.SetOutputToDefaultAudioDevice();
                }
                // Only the clear microphone leaves out what the speakers say.
                speaking = clearMic == null;
                voice.Speak(text);
            }
            catch (Exception) { }   // no speakers: the question is on screen too
            finally { speaking = false; }
        }

        // The plugin wants one of several pictures edited: the goal, what the one before got, then its settings.
        static void EditRequestedPicture(string request)
        {
            if (!File.Exists(request)) { return; }
            string[] lines;
            byte[] jpeg;
            try
            {
                lines = File.ReadAllText(request).Split('\n');
                if (lines.Length < 4 || lines[lines.Length - 1] != "end") { return; }   // still being written
                jpeg = File.ReadAllBytes(request + ".jpg");
                File.Delete(request);
            }
            catch (IOException) { return; }
            Task.Run(() =>
            {
                try { Print("{\"type\":\"each\",\"text\":\"" + Editor.EditOne(lines[0], lines[1], string.Join("\n", lines.Skip(2).Take(lines.Length - 3)), jpeg) + "\"}"); }
                catch (Exception e) { Print("{\"type\":\"eachProblem\",\"message\":\"" + Editor.Safe(e.GetBaseException().Message) + "\"}"); }
            });
        }

        // The Lightroom plugin leaves a list of small pictures, one file a line, and gets a verdict on each back.
        static void CullRequestedPictures(string request)
        {
            if (!File.Exists(request)) { return; }
            string[] files;
            try
            {
                files = File.ReadAllLines(request);
                if (files.Length == 0 || files[files.Length - 1] != "end") { return; }   // still being written
                File.Delete(request);
            }
            catch (IOException) { return; }
            files = files.Take(files.Length - 1).ToArray();
            Task.Run(() =>
            {
                try { Print("{\"type\":\"culled\",\"verdicts\":\"" + string.Join(" ", Assistant.Cull(files)) + "\"}"); }
                catch (Assistant.Problem e) { Print("{\"type\":\"cullProblem\",\"message\":\"" + Regex.Replace(e.Message, "[^\\w .,:()']+", " ") + "\"}"); }
                catch (IOException) { Print("{\"type\":\"cullProblem\",\"message\":\"The small pictures could not be read\"}"); }
            });
        }

        static void Report(Heard h, string text, bool command, bool sentence, bool accepted)
        {
            double age = Age(h);
            Subtitles.Show(accepted ? text : command ? text + "?  Say it again" : "Didn't catch that", accepted ? Subtitles.Accepted : Subtitles.NotUnderstood);
            if (sentence)
            {
                if (h.Audio == null) { return; }
                Print(string.Format(CultureInfo.InvariantCulture, "{{\"type\":\"sentence\",\"ageMs\":{0:0},\"audio\":\"{1}\"}}",
                    age, Convert.ToBase64String(Wav(h.Audio))));
            }
            else if (command)
            {
                if (accepted && Plain(text).EndsWith("stop listening")) { SetListening(false); return; }
                // "unsure" is only there to look back at.
                Print(string.Format(CultureInfo.InvariantCulture, "{{\"type\":\"{0}\",\"text\":\"{1}\",\"confidence\":{2:0.000},\"ageMs\":{3:0}}}",
                    accepted ? "heard" : "unsure", text, h.Confidence, age));
            }
        }

        // ---- the start/stop button
        static readonly object SwitchLock = new object();
        static readonly ManualResetEvent engineIdle = new ManualResetEvent(true);
        static SpeechRecognitionEngine engine;
        static volatile bool listening, starting;
        static ClearMic clearMic;
        static string appName;

        // False if there is no microphone.
        static bool SetListening(bool on)
        {
            lock (SwitchLock)
            {
                if (on && !listening)
                {
                    starting = true;
                    Subtitles.Button("Starting...", Subtitles.Off);
                    clearMic = ClearMic.Open();
                    starting = false;
                    Print("{\"type\":\"microphone\",\"speakersRemoved\":" + (clearMic != null ? "true" : "false,\"why\":\"" + Regex.Replace(ClearMic.Problem, "[^\\w .:()]+", " ").Trim() + "\"") + "}");
                    try
                    {
                        if (clearMic != null) { engine.SetInputToAudioStream(clearMic, new SpeechAudioFormatInfo(16000, AudioBitsPerSample.Sixteen, AudioChannel.Mono)); }
                        else { engine.SetInputToDefaultAudioDevice(); }
                    }
                    catch (InvalidOperationException) { return false; }
                    engineIdle.Reset();
                    engine.RecognizeAsync(RecognizeMode.Multiple);
                    listening = true;
                    GetReady();
                }
                else if (!on && listening)
                {
                    listening = false;
                    if (clearMic != null) { clearMic.Dispose(); }
                    engine.RecognizeAsyncCancel();
                    engineIdle.WaitOne(3000);
                    engine.SetInputToNull();   // lets go of the microphone
                }
                return true;
            }
        }

        static volatile string mode = "";   // which sliders the Lightroom plugin is moving

        static void ReadMode(string request)
        {
            if (!File.Exists(request)) { return; }
            try
            {
                string text = File.ReadAllText(request).Trim();
                if (text.Length == 0) { return; }   // still being written
                File.Delete(request);
                mode = text;
            }
            catch (IOException) { }   // still being written: next time round
        }

        static void ShowState()
        {
            string app = appName == "Lightroom" ? "Lightroom" : "Premiere";
            if (starting) { return; }
            if (!listening) { Subtitles.Button("\u25CB  Start listening", Subtitles.Off); }
            else if (!Front.Is(appName)) { Subtitles.Button("\u25CF  Waiting for " + app + "  \u25A0 Stop", Subtitles.Hearing); }
            else if (!GoogleReady) { Subtitles.Button("\u25CF  Listening without Google  \u25A0 Stop", Subtitles.Accepted); }
            else { Subtitles.Button("\u25CF  Listening" + (mode.Length > 0 ? ": " + mode : "") + "  \u25A0 Stop", Subtitles.Accepted); }
        }

        // Words the better engine should expect, most used first. Much over 400 letters makes it ten times slower.
        static string Prompt(string[] phrases)
        {
            var repeated = phrases.Where(p => p.Contains("*")).SelectMany(p => p.Substring(0, p.IndexOf('*')).Split('|')).Select(w => w + " " + w);
            var rest = phrases.Where(p => !p.Contains("*") && !Regex.IsMatch(p, "^(premiere|activate) | stars?$|^select (first|next|previous) (?!ten$)"));
            string all = string.Join(", ", repeated.Concat(rest));
            return "Commands: " + (all.Length > 400 ? all.Substring(0, all.LastIndexOf(',', 400)) : all) + ".";
        }

        // A recording that arrives as fast as it would be spoken.
        class Spoken : ISoundSource
        {
            readonly byte[] sound;
            readonly int length;
            readonly bool slowly;
            readonly Stopwatch clock = Stopwatch.StartNew();
            public Spoken(byte[] sound, int length, bool slowly) { this.sound = sound; this.length = length; this.slowly = slowly; }
            public long Milliseconds { get { return clock.ElapsedMilliseconds; } }
            public long Written { get { return slowly ? Math.Min(length, clock.ElapsedMilliseconds * 32) : length; } }
            public bool Closed { get { return false; } }
            public byte[] Copy(long from, long to) { return sound.Skip((int)from).Take((int)(to - from)).ToArray(); }
        }

        // How long after the last word the open line answers, sent all at once or while speaking.
        public static void CheckLive(byte[] sound, string[] phrases)
        {
            if (!Assistant.HasKey) { return; }
            int end = sound.Length;
            while (end > 2 && Math.Abs((int)BitConverter.ToInt16(sound, end - 2)) < 200) { end -= 2; }
            end = Math.Min(sound.Length, end + 9600);   // three tenths of a second after it, as when really listening
            var clock = Stopwatch.StartNew();
            using (var line = LiveEar.Open(Assistant.Key(), Vocabulary(phrases), 10000))
            {
                if (line == null) { Console.WriteLine("Live check: it would not open: " + LiveEar.Trouble); return; }
                long ready = clock.ElapsedMilliseconds;
                for (int i = 0; i < 8; i++)
                {
                    bool whileSpeaking = i % 2 == 1;
                    bool early = i % 4 == 3;
                    var spoken = new Spoken(sound, end, whileSpeaking);
                    string text = line.Follow(spoken, 0, () => spoken.Written >= end ? end : -1, 6000, soFar => early && Plain(soFar) == "cull these images");
                    long took = whileSpeaking ? spoken.Milliseconds - end / 32 : spoken.Milliseconds;
                    if (text == null) { Console.WriteLine("Live check: " + LiveEar.Trouble); return; }
                    Console.WriteLine("Live check: heard \"{0}\" in {1} ms, sent {2} (ready after {3} ms).", text, took,
                        early ? "while speaking, taken as soon as it agreed" : whileSpeaking ? "while speaking" : "at once", ready);
                }
                Thread.Sleep(1000);
                Console.WriteLine("Live check: messages were " + line.Kinds);
                clock.Restart();
                line.Begin();
                line.Sound(new byte[32000], 0, 32000);
                Console.WriteLine("Live check: silence gave \"{0}\" in {1} ms, messages {2}", line.End(4000, 1000, soFar => false), clock.ElapsedMilliseconds, line.Kinds);
            }
        }

        // For the installer: which speech engine this PC ended up with, and how quick it is.
        public static int Check(string[] phrases)
        {
            using (var voice = new System.Speech.Synthesis.SpeechSynthesizer())
            using (var sound = new MemoryStream())
            {
                voice.SetOutputToAudioStream(sound, new SpeechAudioFormatInfo(16000, AudioBitsPerSample.Sixteen, AudioChannel.Mono));
                voice.Speak("select next ten");
                voice.SetOutputToNull();
                foreach (var start in new Func<string, Whisper>[] { Whisper.Quick, Whisper.Careful })
                {
                    var clock = Stopwatch.StartNew();
                    using (var engine = start(Prompt(phrases)))
                    {
                        if (engine == null) { continue; }
                        long ready = clock.ElapsedMilliseconds;
                        for (int i = 0; i < 3; i++)
                        {
                            clock.Restart();
                            string text = engine.Hear(Whisper.Wave(sound.ToArray()), 30);
                            Console.WriteLine("Speech check: heard \"{0}\" in {1} ms on the {2} (ready after {3} ms).", text, clock.ElapsedMilliseconds,
                                engine.OnGraphicsCard ? "graphics card" : "processor", ready);
                        }
                    }
                }
                voice.SetOutputToAudioStream(sound, new SpeechAudioFormatInfo(16000, AudioBitsPerSample.Sixteen, AudioChannel.Mono));
                sound.SetLength(0);
                voice.Speak("cull these images");
                voice.SetOutputToNull();
                CheckLive(sound.ToArray(), phrases);
                for (int i = 0; i < 4 && Assistant.HasKey; i++)
                {
                    var clock = Stopwatch.StartNew();
                    try
                    {
                        var heard = Assistant.Listen(Whisper.Wave(sound.ToArray()), phrases);
                        Console.WriteLine("Google check: heard \"{0}\", so \"{1}\", in {2} ms.", heard.Words, heard.Command, clock.ElapsedMilliseconds);
                    }
                    catch (Assistant.Problem e) { Console.WriteLine("Google check: {0} ({1} ms).", e.Message, clock.ElapsedMilliseconds); break; }
                }
                foreach (string request in new[] { "it's too dark and a bit cold", "a bit less than that", "edit these pictures", "fix that one", "what's for dinner tonight mum" })
                {
                    if (!Assistant.HasKey) { break; }
                    var clock = Stopwatch.StartNew();
                    try
                    {
                        var plan = Editor.Think(request, "Screen: develop\nPictures selected: 3\nThe picture in front:\nIMG_1.CR3, 1 of 40, no stars, no flag\nTemperature=4800 Tint=5 Exposure=-1.2 Contrast=0 Highlights=0 Shadows=0",
                            null, phrases, ToPattern(phrases));
                        Console.WriteLine("AI check: \"{0}\" gave [{1}] say \"{2}\" ask \"{3}\"{4} in {5} ms.", request, string.Join("; ", plan.Steps), plan.Say, plan.Question,
                            plan.ForYou ? "" : " (not for me)", clock.ElapsedMilliseconds);
                    }
                    catch (Assistant.Problem e) { Console.WriteLine("AI check: {0} ({1} ms).", e.Message, clock.ElapsedMilliseconds); }
                }
                if (!Assistant.HasKey) { Console.WriteLine("Google check: no Gemini key saved yet, so only the engines on this PC are used."); }
                if (Whisper.Trouble.Length > 0) { Console.WriteLine("Speech check: a speech engine would not start. " + Whisper.Trouble); }
            }
            for (int i = 0; i < 3; i++)
            {
                var opening = Stopwatch.StartNew();
                using (var mic = ClearMic.Open())
                {
                    Console.WriteLine("Microphone check: " + (mic != null ? "speaker sound is taken out." : "speaker sound can't be taken out here (" + ClearMic.Problem.Trim() + ").") + " (" + opening.ElapsedMilliseconds + " ms)");
                }
            }
            return 0;
        }

        // outFile: events go to that file, and we finish when it is deleted or the app closes. Without it, events
        // go to stdout and we finish when stdin closes.
        // app: only listen to what is said while this program is in front.
        public static int Run(string[] phrases, string waveFile, string outFile, string app, bool startPaused)
        {
            outputFile = outFile;
            appName = app;
            sentences = outFile.Length == 0;
            pattern = ToPattern(phrases);
            allPhrases = phrases.Where(p => !p.Contains("*")).Select(Plain).ToArray();
            allPhrasesAsGiven = phrases;
            wakeWordOnly = phrases.All(p => p.StartsWith("premiere"));
            live = waveFile.Length == 0;
            var info = PickRecognizer();
            if (info == null)
            {
                Error("Windows has no English speech recognition. Add it in Settings, Time and language, Speech.");
                return 2;
            }
            if (live)
            {
                Subtitles.Start();
                Subtitles.Button("Starting...", Subtitles.Off);
            }
            whisper = Whisper.Quick(Prompt(phrases));
            // The careful one takes several seconds to load, so it joins in when it is ready.
            var loading = whisper == null ? null : Task.Run(() => { careful = Whisper.Careful(Prompt(phrases)); });
            if (!live && loading != null) { loading.Wait(); }

            using (whisper)   // the careful one closes with us
            using (engine = new SpeechRecognitionEngine(info))
            using (var queue = new BlockingCollection<Heard>())
            {
                var commands = ToGrammar(phrases);
                commands.Culture = info.Culture;
                engine.LoadGrammar(new Grammar(commands) { Name = "commands" });
                if (sentences)
                {
                    // "Premiere, <anything>": the panel sends the recording off to be understood.
                    var sentence = new GrammarBuilder("premiere");
                    sentence.AppendDictation();
                    sentence.Culture = info.Culture;
                    engine.LoadGrammar(new Grammar(sentence) { Name = "sentence" });
                }
                // Soaks up ordinary talking, so it isn't forced into the nearest command.
                engine.LoadGrammar(new DictationGrammar { Name = "other" });
                engine.EndSilenceTimeout = TimeSpan.FromMilliseconds(250);
                engine.EndSilenceTimeoutAmbiguous = TimeSpan.FromMilliseconds(sentences ? 900 : 350);

                Action<Heard> add = h => { h.Google = Task.Run(() => AskGoogle(h)); queue.Add(h); };
                Func<bool> ignore = () => live && (speaking || !listening || !Front.Is(app));
                var known = phrases.SelectMany(p => p.Split('*')[0].Split('|')).ToArray();
                Turn turn = null;
                ClearMic turnMic = null;
                long lastEnd = 0;
                Task lastAnswer = null;
                engine.SpeechDetected += (s, e) =>
                {
                    var mic = clearMic;
                    if (mic != turnMic) { turn = null; lastEnd = 0; turnMic = mic; }   // stopped and started again
                    if (turn != null || mic == null || ignore() || !GoogleReady) { return; }
                    // From a little before, as Windows takes a moment to notice.
                    turn = Turn.Start(mic, Math.Max(lastEnd, mic.Written - 25600), lastAnswer);
                    lastAnswer = turn.Answer;
                };
                // The phrase is over. h is null if it isn't for us.
                Action<Heard> finish = h =>
                {
                    var mic = clearMic;
                    if (turn == null) { return; }
                    lastEnd = mic == null ? 0 : mic.Written;
                    turn.Stop(lastEnd, h);
                    if (h != null) { h.Turn = turn; }
                    turn = null;
                };
                engine.SpeechHypothesized += (s, e) =>
                {
                    if (!ignore()) { GetReady(); }
                    // Early guesses at free speech are mostly wrong, so only show ones on the way to a command.
                    if (!ignore() && turn == null) { Subtitles.Show(known.Any(k => k.StartsWith(Words(e.Result.Text)[0])) ? e.Result.Text : "...", Subtitles.Hearing); }
                };
                engine.SpeechRecognized += (s, e) =>
                {
                    if (ignore()) { finish(null); return; }
                    var h = new Heard { Text = WriteOut(e.Result.Text), Confidence = e.Result.Confidence, Grammar = e.Result.Grammar.Name,
                        Audio = e.Result.Audio, Forced = sentenceNext };
                    finish(h);
                    add(h);
                    sentenceNext = false;
                };
                engine.SpeechRecognitionRejected += (s, e) =>
                {
                    // Windows made nothing of it; the others may.
                    if ((whisper != null || Assistant.HasKey) && !ignore() && e.Result != null && e.Result.Audio != null)
                    {
                        var h = new Heard { Text = "", Grammar = "none", Audio = e.Result.Audio };
                        finish(h);
                        add(h);
                    }
                    else { finish(null); }
                };
                engine.RecognizeCompleted += (s, e) => engineIdle.Set();
                var worker = new Thread(() => { foreach (var h in queue.GetConsumingEnumerable()) { Decide(h, queue.Count > 0); } });
                worker.IsBackground = true;
                worker.Start();

                if (!live)
                {
                    engineIdle.Reset();
                    engine.SetInputToWaveFile(waveFile);
                    engine.RecognizeAsync(RecognizeMode.Multiple);
                    engineIdle.WaitOne();
                    queue.CompleteAdding();
                    worker.Join();
                    thinking.Wait();
                    CloseEar();
                    return 0;
                }

                const string NoMicrophone = "No microphone found. Plug one in and make it the default in Windows sound settings.";
                Subtitles.Clicked = () =>
                {
                    if (!SetListening(!listening)) { Subtitles.Show("No microphone found", Subtitles.NotUnderstood); }
                    ShowState();
                };
                if (!startPaused && !SetListening(true))
                {
                    Error(NoMicrophone);
                    return 3;
                }
                var state = new System.Threading.Timer(_ => ShowState(), null, 0, 400);
                Print("{\"type\":\"ready\"}");
                if (sentences) { ReadInput(); }
                else
                {
                    while (File.Exists(outFile) && Process.GetProcessesByName(app).Length > 0)
                    {
                        PressRequestedKeys(outFile + ".keys");
                        ReadMode(outFile + ".mode");
                        CullRequestedPictures(outFile + ".cull");
                        EditRequestedPicture(outFile + ".each");
                        Thread.Sleep(100);
                    }
                    File.Delete(outFile);
                }
                state.Dispose();
                SetListening(false);
                CloseEar();
                return 0;
            }
        }

        // The Lightroom plugin can't press shortcuts itself, so it asks through this file.
        static void PressRequestedKeys(string request)
        {
            if (!File.Exists(request)) { return; }
            try
            {
                string keys = File.ReadAllText(request).Trim();
                if (keys.Length == 0) { return; }   // still being written
                File.Delete(request);
                Keys.Press(keys);
            }
            catch (IOException) { }   // still being written: next time round
        }

        static void ReadInput()
        {
            int lastLevel = -1;
            engine.AudioLevelUpdated += (s, e) =>
            {
                if (e.AudioLevel == lastLevel) { return; }
                lastLevel = e.AudioLevel;
                Print("{\"type\":\"level\",\"value\":" + e.AudioLevel + "}");
            };
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                if (line.StartsWith("KEYS ")) { Print("{\"type\":\"keys\",\"ok\":" + (Keys.Press(line.Substring(5).Trim()) ? "true" : "false") + "}"); }
                // What the panel's AI has to say.
                if (line.StartsWith("ASK ")) { string question = line.Substring(4); Task.Run(() => AskThem(question)); }
                if (line.StartsWith("DONE ")) { Subtitles.Show(line.Substring(5), Subtitles.Accepted, 5000); }
                if (line.StartsWith("SORRY ")) { Subtitles.Show(line.Substring(6), Subtitles.NotUnderstood, 5000); }
                if (line == "SENTENCE") { SetListening(true); sentenceNext = true; }
            }
        }

        static class Front
        {
            [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
            [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);

            // Whether the window in front belongs to this program.
            public static bool Is(string app)
            {
                uint id;
                GetWindowThreadProcessId(GetForegroundWindow(), out id);
                try { return Process.GetProcessById((int)id).ProcessName.StartsWith(app, StringComparison.OrdinalIgnoreCase); }
                catch (ArgumentException) { return false; }
                catch (InvalidOperationException) { return false; }
            }
        }

        static class Keys
        {
            [DllImport("user32.dll")] static extern short VkKeyScan(char c);
            [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint mapType);
            [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);

            static readonly Dictionary<string, byte> Named = new Dictionary<string, byte>
            {
                { "ctrl", 0x11 }, { "shift", 0x10 }, { "alt", 0x12 }, { "enter", 0x0D }, { "delete", 0x2E }
            };

            static void Send(byte key, bool up)
            {
                uint flags = (key == 0x2E ? 1u : 0u) | (up ? 2u : 0u);   // Delete is an extended key
                keybd_event(key, (byte)MapVirtualKey(key, 0), flags, UIntPtr.Zero);
            }

            public static bool Press(string combo)
            {
                if (!Front.Is(appName)) { return false; }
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
