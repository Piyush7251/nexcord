import 'dart:convert';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';
import '../models/models.dart';

class SyncResult {
  final NexcordUser me;
  final List<NexcordServer> servers;
  final List<String> friends;
  final List<String> incoming;
  final List<String> outgoing;
  final List<String> dms;
  final Map<String, NexcordUser> users;
  final Map<String, SquadLobbyState> squadState;
  final String? voiceServerId;
  final String? voiceChannelId;
  final DirectCallInfo? activeDirectCall;

  SyncResult({
    required this.me,
    required this.servers,
    required this.friends,
    required this.incoming,
    required this.outgoing,
    required this.dms,
    required this.users,
    required this.squadState,
    this.voiceServerId,
    this.voiceChannelId,
    this.activeDirectCall,
  });
}

class ApiException implements Exception {
  final int statusCode;
  final String message;
  ApiException(this.statusCode, this.message);
  @override
  String toString() => 'ApiException($statusCode): $message';
}

class ApiService {
  static const _kSessionKey = 'nexcord_flutter_session';
  static const _kAuthTokenKey = 'nexcord_flutter_auth_token';
  static const _kCookieKey = 'nexcord_flutter_cookies';
  static const _kCachedUserKey = 'nexcord_flutter_cached_user';
  static const _kBaseUrlKey = 'nexcord_flutter_api_base';

  String sessionToken = '';
  String cookies = '';
  String baseUrl = defaultBaseUrl();

  static String defaultBaseUrl() {
    return 'https://nexcord-a85i.onrender.com';
  }

  Future<void> loadSaved() async {
    final prefs = await SharedPreferences.getInstance();
    sessionToken = prefs.getString(_kSessionKey) ?? prefs.getString(_kAuthTokenKey) ?? '';
    cookies = prefs.getString(_kCookieKey) ?? '';
    if (sessionToken.isNotEmpty && !cookies.contains('nexcord_session=')) {
      cookies = 'nexcord_session=$sessionToken; auth_token=$sessionToken';
    }
    final savedBase = prefs.getString(_kBaseUrlKey);
    if (savedBase != null && savedBase.trim().isNotEmpty) {
      baseUrl = savedBase.trim().replaceAll(RegExp(r'/+$'), '');
    }
  }

  Future<void> setBaseUrl(String url) async {
    final clean = url.trim().replaceAll(RegExp(r'/+$'), '');
    baseUrl = clean.isEmpty ? defaultBaseUrl() : clean;
    final prefs = await SharedPreferences.getInstance();
    if (clean.isEmpty) {
      await prefs.remove(_kBaseUrlKey);
    } else {
      await prefs.setString(_kBaseUrlKey, baseUrl);
    }
  }

  Future<void> setSession(String tok) async {
    sessionToken = tok;
    final prefs = await SharedPreferences.getInstance();
    if (tok.isEmpty) {
      await prefs.remove(_kSessionKey);
      await prefs.remove(_kAuthTokenKey);
      await prefs.remove(_kCookieKey);
      await prefs.remove(_kCachedUserKey);
      cookies = '';
    } else {
      await prefs.setString(_kSessionKey, tok);
      await prefs.setString(_kAuthTokenKey, tok);
      if (!cookies.contains('nexcord_session=')) {
        cookies = 'nexcord_session=$tok; auth_token=$tok';
      }
      await prefs.setString(_kCookieKey, cookies);
    }
  }

  Future<void> cacheUser(NexcordUser user) async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(_kCachedUserKey, jsonEncode(user.toJson()));
    } catch (_) {}
  }

  Future<NexcordUser?> getCachedUser() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final str = prefs.getString(_kCachedUserKey);
      if (str != null && str.isNotEmpty) {
        final decoded = jsonDecode(str);
        if (decoded is Map<String, dynamic>) {
          return NexcordUser.fromJson(decoded);
        }
      }
    } catch (_) {}
    return null;
  }

  void _updateCookiesFromHeaders(String? setCookieHeader) {
    if (setCookieHeader == null || setCookieHeader.isEmpty) return;
    final cookieMap = <String, String>{};
    if (cookies.isNotEmpty) {
      for (final pair in cookies.split(';')) {
        final kv = pair.trim().split('=');
        if (kv.length == 2 && kv[0].isNotEmpty) {
          cookieMap[kv[0].trim()] = kv[1].trim();
        }
      }
    }
    final rawDirectives = setCookieHeader.split(',');
    for (final dir in rawDirectives) {
      final firstPart = dir.split(';').first.trim();
      final kv = firstPart.split('=');
      if (kv.length == 2 && kv[0].isNotEmpty) {
        cookieMap[kv[0].trim()] = kv[1].trim();
      }
    }
    cookies = cookieMap.entries.map((e) => '${e.key}=${e.value}').join('; ');
    SharedPreferences.getInstance().then((p) => p.setString(_kCookieKey, cookies)).catchError((_) => false);
  }

  Map<String, String> _headers() => {
        'Content-Type': 'application/json',
        if (sessionToken.isNotEmpty) 'Authorization': 'Bearer $sessionToken',
        if (sessionToken.isNotEmpty) 'X-Auth-Token': sessionToken,
        if (sessionToken.isNotEmpty)
          'Cookie': cookies.isNotEmpty
              ? cookies
              : 'nexcord_session=$sessionToken; auth_token=$sessionToken',
      };

  Future<Map<String, dynamic>> _req(String method, String path, [Map<String, dynamic>? body]) async {
    final uri = Uri.parse('$baseUrl$path');
    late http.Response res;
    if (method == 'GET') {
      res = await http.get(uri, headers: _headers()).timeout(const Duration(seconds: 10));
    } else if (method == 'POST') {
      res = await http.post(uri, headers: _headers(), body: jsonEncode(body ?? {})).timeout(const Duration(seconds: 10));
    } else if (method == 'PATCH') {
      res = await http.patch(uri, headers: _headers(), body: jsonEncode(body ?? {})).timeout(const Duration(seconds: 10));
    } else if (method == 'DELETE') {
      res = await http.delete(uri, headers: _headers()).timeout(const Duration(seconds: 10));
    } else {
      throw UnsupportedError('Unsupported method $method');
    }

    final setCookie = res.headers['set-cookie'];
    if (setCookie != null && setCookie.isNotEmpty) {
      _updateCookiesFromHeaders(setCookie);
    }

    final decoded = res.body.isNotEmpty ? jsonDecode(res.body) : <String, dynamic>{};
    final map = decoded is Map<String, dynamic> ? decoded : <String, dynamic>{};
    if (res.statusCode >= 400) {
      throw ApiException(res.statusCode, map['error']?.toString() ?? 'Request failed (${res.statusCode})');
    }
    return map;
  }

  Future<NexconnConfig> getConfig() async {
    final j = await _req('GET', '/api/config');
    return NexconnConfig.fromJson(j);
  }

  Future<Map<String, dynamic>> saveCredentials({
    required String appKey,
    required String appSecret,
    required String apiHost,
    required int areaCode,
    String fast2smsApiKey = '',
  }) =>
      _req('POST', '/api/config/credentials', {
        'appKey': appKey,
        'appSecret': appSecret,
        'apiHost': apiHost,
        'areaCode': areaCode,
        if (fast2smsApiKey.isNotEmpty) 'fast2smsApiKey': fast2smsApiKey,
      });

  Future<Map<String, dynamic>> sendOtp(String phone, {String channel = 'whatsapp'}) async {
    return _req('POST', '/api/auth/send-otp', {'phone': phone, 'channel': channel});
  }

  Future<({String session, NexcordUser user, String nexconnToken})> verifyOtp({
    required String phone,
    required String otp,
    String? displayName,
  }) async {
    final j = await _req('POST', '/api/auth/verify-otp', {
      'phone': phone,
      'otp': otp,
      if (displayName != null && displayName.isNotEmpty) 'displayName': displayName,
    });
    final tok = j['session']?.toString() ?? '';
    await setSession(tok);
    return (
      session: tok,
      user: NexcordUser.fromJson(j['user'] as Map<String, dynamic>),
      nexconnToken: j['nexconnToken']?.toString() ?? '',
    );
  }

  Future<({String session, NexcordUser user, String nexconnToken})> firebaseLogin({
    required String phone,
    required String idToken,
    String? displayName,
  }) async {
    final j = await _req('POST', '/api/auth/firebase-login', {
      'phone': phone,
      'idToken': idToken,
      if (displayName != null && displayName.isNotEmpty) 'displayName': displayName,
    });
    final tok = j['session']?.toString() ?? '';
    await setSession(tok);
    return (
      session: tok,
      user: NexcordUser.fromJson(j['user'] as Map<String, dynamic>),
      nexconnToken: j['nexconnToken']?.toString() ?? '',
    );
  }

  Future<({String session, NexcordUser user, String nexconnToken})> demoLogin([String? displayName]) async {
    final j = await _req('POST', '/api/auth/demo', {if (displayName != null) 'displayName': displayName});
    final tok = j['session']?.toString() ?? '';
    await setSession(tok);
    return (
      session: tok,
      user: NexcordUser.fromJson(j['user'] as Map<String, dynamic>),
      nexconnToken: j['nexconnToken']?.toString() ?? '',
    );
  }

  Future<({String session, NexcordUser user, String nexconnToken})> login(String username, String password) async {
    final j = await _req('POST', '/api/auth/login', {'username': username, 'password': password});
    final tok = j['session']?.toString() ?? '';
    await setSession(tok);
    return (
      session: tok,
      user: NexcordUser.fromJson(j['user'] as Map<String, dynamic>),
      nexconnToken: j['nexconnToken']?.toString() ?? '',
    );
  }

  Future<({String session, NexcordUser user, String nexconnToken})> register(
      String username, String password, String displayName) async {
    final j = await _req('POST', '/api/auth/register', {
      'username': username,
      'password': password,
      'displayName': displayName,
    });
    final tok = j['session']?.toString() ?? '';
    await setSession(tok);
    return (
      session: tok,
      user: NexcordUser.fromJson(j['user'] as Map<String, dynamic>),
      nexconnToken: j['nexconnToken']?.toString() ?? '',
    );
  }

  Future<({NexcordUser user, String nexconnToken})> me() async {
    final j = await _req('GET', '/api/me');
    return (
      user: NexcordUser.fromJson(j['user'] as Map<String, dynamic>),
      nexconnToken: j['nexconnToken']?.toString() ?? '',
    );
  }

  Future<void> logout() async {
    await _req('POST', '/api/auth/logout').catchError((_) => <String, dynamic>{});
    await setSession('');
  }

  Future<void> updateMe(Map<String, dynamic> patch) async {
    await _req('PATCH', '/api/me', patch);
  }

  Future<SyncResult> sync() async {
    final j = await _req('GET', '/api/sync');
    final usersMap = <String, NexcordUser>{};
    final usersRaw = j['users'] as Map<String, dynamic>? ?? {};
    for (final e in usersRaw.entries) {
      usersMap[e.key] = NexcordUser.fromJson(e.value as Map<String, dynamic>);
    }
    final squadMap = <String, SquadLobbyState>{};
    final squadRaw = j['squadState'] as Map<String, dynamic>? ?? {};
    for (final e in squadRaw.entries) {
      squadMap[e.key] = SquadLobbyState.fromJson(e.value as Map<String, dynamic>);
    }
    final mv = j['myVoice'] as Map<String, dynamic>?;
    final dcRaw = j['activeDirectCall'] as Map<String, dynamic>?;
    return SyncResult(
      me: NexcordUser.fromJson(j['me'] as Map<String, dynamic>),
      servers: (j['servers'] as List<dynamic>? ?? [])
          .map((s) => NexcordServer.fromJson(s as Map<String, dynamic>))
          .toList(),
      friends: (j['friends'] as List<dynamic>? ?? []).map((e) => e.toString()).toList(),
      incoming: (j['incoming'] as List<dynamic>? ?? []).map((e) => e.toString()).toList(),
      outgoing: (j['outgoing'] as List<dynamic>? ?? []).map((e) => e.toString()).toList(),
      dms: (j['dms'] as List<dynamic>? ?? []).map((e) => e.toString()).toList(),
      users: usersMap,
      squadState: squadMap,
      voiceServerId: mv?['serverId']?.toString(),
      voiceChannelId: mv?['channelId']?.toString(),
      activeDirectCall: dcRaw != null ? DirectCallInfo.fromJson(dcRaw) : null,
    );
  }

  Future<List<ChatMessage>> getMessages(String targetKey) async {
    final j = await _req('GET', '/api/messages/${Uri.encodeComponent(targetKey)}');
    return (j['messages'] as List<dynamic>? ?? [])
        .map((m) => ChatMessage.fromJson(m as Map<String, dynamic>))
        .toList();
  }

  Future<ChatMessage> postMessage(
    String targetKey, {
    required String text,
    String type = 'text',
    ReplyRef? replyTo,
    Map<String, dynamic>? metadata,
    String nexconnMessageId = '',
  }) async {
    final j = await _req('POST', '/api/messages/${Uri.encodeComponent(targetKey)}', {
      'text': text,
      'type': type,
      if (replyTo != null) 'replyTo': replyTo.toJson(),
      if (metadata != null) 'metadata': metadata,
      if (nexconnMessageId.isNotEmpty) 'nexconnMessageId': nexconnMessageId,
    });
    return ChatMessage.fromJson(j['message'] as Map<String, dynamic>);
  }

  Future<void> editMessage(String targetKey, String msgId, String text) =>
      _req('PATCH', '/api/messages/${Uri.encodeComponent(targetKey)}/$msgId', {'text': text});

  Future<void> deleteMessage(String targetKey, String msgId) =>
      _req('DELETE', '/api/messages/${Uri.encodeComponent(targetKey)}/$msgId');

  Future<void> reactMessage(String targetKey, String msgId, String emoji) =>
      _req('POST', '/api/messages/${Uri.encodeComponent(targetKey)}/$msgId/react', {'emoji': emoji});

  Future<void> pinMessage(String serverId, String channelId, ChatMessage msg) =>
      _req('POST', '/api/servers/$serverId/pins', {
        'channelId': channelId,
        'message': {
          'id': msg.id,
          'senderId': msg.senderId,
          'text': msg.text,
          'createdAt': msg.createdAt,
        },
      });

  Future<SquadLobbyState> updateSquadState(
      String serverId, String channelId, {String? game, String? map, bool? ready}) async {
    final j = await _req('POST', '/api/squad/$serverId/$channelId', {
      if (game != null) 'game': game,
      if (map != null) 'map': map,
      if (ready != null) 'ready': ready,
    });
    return SquadLobbyState.fromJson(j['state'] as Map<String, dynamic>);
  }

  Future<void> sendLiveHype(String serverId, String channelId, String emoji, [String? text]) =>
      _req('POST', '/api/live-hype', {
        'serverId': serverId,
        'channelId': channelId,
        'emoji': emoji,
        if (text != null) 'text': text,
      });

  Future<void> startLive(String serverId, String channelId, {String title = '', String mode = 'camera'}) =>
      _req('POST', '/api/servers/$serverId/channels/$channelId/live/start', {
        'title': title,
        'mode': mode,
      });

  Future<void> stopLive(String serverId, String channelId) =>
      _req('POST', '/api/servers/$serverId/channels/$channelId/live/stop');

  Future<void> joinLive(String serverId, String channelId) =>
      _req('POST', '/api/servers/$serverId/channels/$channelId/live/join');

  Future<void> leaveLive(String serverId, String channelId) =>
      _req('POST', '/api/servers/$serverId/channels/$channelId/live/leave');

  Future<VoiceJoinResult> joinVoice(String serverId, String channelId) async {
    final j = await _req('POST', '/api/voice/join', {'serverId': serverId, 'channelId': channelId});
    return VoiceJoinResult.fromJson(j);
  }

  Future<void> updateVoiceState({bool? muted, bool? deafened, bool? video, bool? streaming}) =>
      _req('POST', '/api/voice/state', {
        if (muted != null) 'muted': muted,
        if (deafened != null) 'deafened': deafened,
        if (video != null) 'video': video,
        if (streaming != null) 'streaming': streaming,
      });

  Future<void> leaveVoice() => _req('POST', '/api/voice/leave');

  Future<void> setVoiceCallId(String callId) =>
      _req('POST', '/api/voice/call', {'callId': callId});

  Future<List<ContactMatch>> matchContacts({
    List<Map<String, String>>? contacts,
    List<String>? phoneNumbers,
  }) async {
    final res = await _req('POST', '/api/contacts/match', {
      if (contacts != null) 'contacts': contacts,
      if (phoneNumbers != null) 'phoneNumbers': phoneNumbers,
    });
    final rawList = (res['matches'] as List?) ?? const [];
    return rawList
        .whereType<Map>()
        .map((e) => ContactMatch.fromJson(Map<String, dynamic>.from(e)))
        .toList();
  }

  Future<DirectCallInfo> startDirectCall({
    String? targetUserId,
    String? phone,
    String mediaType = 'audio',
    String contactName = '',
  }) async {
    final res = await _req('POST', '/api/calls/start', {
      if (targetUserId != null && targetUserId.isNotEmpty)
        'targetUserId': targetUserId,
      if (phone != null && phone.isNotEmpty) 'phone': phone,
      'mediaType': mediaType,
      if (contactName.isNotEmpty) 'contactName': contactName,
    });
    return DirectCallInfo.fromJson(
      Map<String, dynamic>.from((res['call'] as Map?) ?? const {}),
    );
  }

  Future<DirectCallInfo> acceptDirectCall(
    String callId, {
    String mediaType = 'audio',
  }) async {
    final res = await _req('POST', '/api/calls/accept', {
      'callId': callId,
      'mediaType': mediaType,
    });
    return DirectCallInfo.fromJson(
      Map<String, dynamic>.from((res['call'] as Map?) ?? const {}),
    );
  }

  Future<void> endDirectCall(String callId, {String reason = 'hangup'}) =>
      _req('POST', '/api/calls/end', {'callId': callId, 'reason': reason});

  Future<void> requestFriend(String identifier) {
    final trimmed = identifier.trim();
    final digits = trimmed.replaceAll(RegExp(r'\D'), '');
    final looksLikePhone =
        trimmed.startsWith('+') || (digits.length >= 8 && digits.length >= trimmed.length - 4);
    return _req(
      'POST',
      '/api/friends/request',
      looksLikePhone ? {'phone': trimmed} : {'username': trimmed},
    );
  }

  Future<void> requestFriendById(String userId) =>
      _req('POST', '/api/friends/request', {'userId': userId});

  Future<void> acceptFriend(String userId) => _req('POST', '/api/friends/accept', {'userId': userId});
  Future<void> declineFriend(String userId) => _req('POST', '/api/friends/decline', {'userId': userId});
  Future<void> openDm(String userId) => _req('POST', '/api/dms/open', {'userId': userId});

  Future<NexcordServer> createServer(String name, {String template = 'gaming'}) async {
    final j = await _req('POST', '/api/servers', {'name': name, 'template': template});
    return NexcordServer.fromJson(j['server'] as Map<String, dynamic>);
  }

  Future<NexcordServer> joinInvite(String code) async {
    final j = await _req('POST', '/api/invites/${Uri.encodeComponent(code)}/join');
    return NexcordServer.fromJson(j['server'] as Map<String, dynamic>);
  }

  Future<void> createChannel(String serverId, String name, String type, String? categoryId) =>
      _req('POST', '/api/servers/$serverId/channels', {
        'name': name,
        'type': type,
        'categoryId': categoryId,
      });

  Future<NexcordServer> updateServer(
    String serverId, {
    String? name,
    String? description,
    String? iconColor,
    String? iconUrl,
    String? bannerUrl,
  }) async {
    final j = await _req('PATCH', '/api/servers/$serverId', {
      if (name != null) 'name': name,
      if (description != null) 'description': description,
      if (iconColor != null) 'iconColor': iconColor,
      if (iconUrl != null) 'iconUrl': iconUrl,
      if (bannerUrl != null) 'bannerUrl': bannerUrl,
    });
    return NexcordServer.fromJson(j['server'] as Map<String, dynamic>);
  }

  Future<void> setMemberRole(String serverId, String userId, String role) =>
      _req('POST', '/api/servers/$serverId/members/$userId/role', {'role': role});

  Future<List<Map<String, dynamic>>> getWebRtcIceServers() async {
    final j = await _req('GET', '/api/webrtc/config');
    return ((j['iceServers'] as List?) ?? [])
        .map((e) => Map<String, dynamic>.from(e as Map))
        .toList();
  }

  Future<void> sendWebRtcSignal(String to, Map<String, dynamic> signal, [String callId = '']) =>
      _req('POST', '/api/webrtc/signal', {
        'to': to,
        'signal': signal,
        'callId': callId,
      });

  Future<List<Map<String, dynamic>>> getWebRtcSignals({int? after}) async {
    final res = await pollWebRtcSignals(after: after ?? 0);
    return res.signals;
  }

  Future<({List<Map<String, dynamic>> signals, int cursor})> pollWebRtcSignals({int after = 0}) async {
    final path = after > 0 ? '/api/webrtc/signals?after=$after' : '/api/webrtc/signals';
    final j = await _req('GET', path);
    final signals = ((j['signals'] as List?) ?? [])
        .map((e) => Map<String, dynamic>.from(e as Map))
        .toList();
    final rawCursor = j['cursor'];
    final cursor = rawCursor is int
        ? rawCursor
        : (rawCursor != null ? (int.tryParse(rawCursor.toString()) ?? after) : after);
    return (signals: signals, cursor: cursor);
  }
}
