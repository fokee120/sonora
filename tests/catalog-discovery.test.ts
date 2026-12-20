import test from 'node:test';
import assert from 'node:assert/strict';
import { YoutubeMusicClient } from '../src/server/ytmusic/YoutubeMusicClient.js';
const endpoint=(id:string,type:string)=>({browseEndpoint:{browseId:id,browseEndpointContextSupportedConfigs:{browseEndpointContextMusicConfig:{pageType:type}}}});
const column=(runs:any[])=>({musicResponsiveListItemFlexColumnRenderer:{text:{runs}}});
const thumbnail={musicThumbnailRenderer:{thumbnail:{thumbnails:[{url:'https://image.test/large',width:544}]}}};
function responsive(id:string,title:string){return {musicResponsiveListItemRenderer:{
 navigationEndpoint:endpoint(id,id.startsWith('UC')?'MUSIC_PAGE_TYPE_ARTIST':'MUSIC_PAGE_TYPE_ALBUM'),
 flexColumns:[column([{text:title}]),column([{text:'Album • '},{text:'RINI',navigationEndpoint:endpoint('UCfixture','MUSIC_PAGE_TYPE_ARTIST')},{text:' • 2021'}])],thumbnail,
}};}
test('catalog search retains artists and albums without treating them as songs',async()=>{
 const client=new YoutubeMusicClient();
 const shelf={musicShelfRenderer:{title:{runs:[{text:'Artists'}]},contents:[responsive('UCfixture','RINI'),responsive('MPREfixture','Constellations'),responsive('UCfixture','RINI')]}};
 (client as any).innertubePost=async()=>({contents:{tabbedSearchResultsRenderer:{tabs:[{tabRenderer:{content:{sectionListRenderer:{contents:[shelf]}}}}]}}});
 const result=await client.search('RINI','artists');
 assert.equal(result.artists?.length,1);assert.equal(result.artists?.[0].browseId,'UCfixture');assert.equal(result.albums?.[0].artist,'RINI');assert.equal(result.albums?.[0].artistId,'UCfixture');assert.equal(result.albums?.[0].year,2021);assert.equal(result.albums?.[0].artworkUrl,'https://image.test/large');assert.deepEqual(result.songs,[]);
});
test('album browse fills missing artists and covers and reads fixed-column durations',async()=>{
 const client=new YoutubeMusicClient();let calls=0;
 const header={musicResponsiveHeaderRenderer:{
  title:{runs:[{text:'Constellations'}]},subtitle:{runs:[{text:'Album • 2021'}]},
  straplineTextOne:{runs:[{text:'RINI',navigationEndpoint:endpoint('UCfixture','MUSIC_PAGE_TYPE_ARTIST')}]},thumbnail,
 }};
 const row={musicResponsiveListItemRenderer:{
  playlistItemData:{videoId:'abcdefghijk'},flexColumns:[column([{text:'Aphrodite'}]),column([])],
  fixedColumns:[{musicResponsiveListItemFixedColumnRenderer:{text:{runs:[{text:'3:41'}]}}}],
 }};
 (client as any).innertubePost=async()=>{calls++;return {contents:{header,musicPlaylistShelfRenderer:{contents:[row]}}};};
 const result=await client.browse('MPREfixture');
 assert.equal(result.artist,'RINI');assert.equal(result.artistId,'UCfixture');assert.equal(result.year,2021);
 assert.equal(result.songs[0].durationSeconds,221);assert.equal(result.songs[0].artist,'RINI');assert.equal(result.songs[0].album,'Constellations');assert.equal(result.songs[0].albumId,'MPREfixture');assert.equal(result.songs[0].thumbnailUrl,'https://image.test/large');
 await client.browse('MPREfixture');assert.equal(calls,1);
});

test('an initial album response missing its tracks can be retried and is not cached', async () => {
 const client = new YoutubeMusicClient();
 const header = { musicResponsiveHeaderRenderer: { title: { simpleText: 'Retry album' } } };
 const track = { musicResponsiveListItemRenderer: {
  playlistItemData: { videoId: 'abcdefghijk' },
  flexColumns: [column([{ text: 'Recovered song' }]), column([{ text: 'Fixture artist' }])],
 } };
 let calls = 0;
 (client as any).innertubePost = async () => ({
  header,
  contents: ++calls === 1 ? [] : [track],
 });
 await assert.rejects(client.browse('MPREretryAlbum'), /album.*tracks/i);
 assert.equal((await client.browse('MPREretryAlbum')).songs[0].title, 'Recovered song');
 await client.browse('MPREretryAlbum');
 assert.equal(calls, 2);
});

test('an artist header can be valid before the artist has any releases', async () => {
 const client = new YoutubeMusicClient();
 (client as any).innertubePost = async () => ({
  header: { musicImmersiveHeaderRenderer: { title: { simpleText: 'New artist' } } },
 });
 const result = await client.browse('UCnewArtist');
 assert.equal(result.title, 'New artist');
 assert.deepEqual(result.songs, []);
 assert.deepEqual(result.albums, []);
});

test('artist browse includes the full discography and deduplicates the initial shelf', async () => {
 const client = new YoutubeMusicClient();
 const calls: any[] = [];
 (client as any).innertubePost = async (_path: string, body: any) => {
  calls.push(body);
  if (body.browseId === 'MPADfixture') return {contents:[responsive('MPREshelf','Shelf album'),responsive('MPREmissing','Secret Combination')]};
  return {
   header:{musicImmersiveHeaderRenderer:{title:{simpleText:'Randy Crawford'}}},
   contents:[{musicCarouselShelfRenderer:{header:{musicCarouselShelfBasicHeaderRenderer:{
    moreContentButton:{buttonRenderer:{navigationEndpoint:{browseEndpoint:{
     browseId:'MPADfixture',params:'fixture-params',browseEndpointContextSupportedConfigs:{browseEndpointContextMusicConfig:{pageType:'MUSIC_PAGE_TYPE_ARTIST_DISCOGRAPHY'}},
    }}}},
   }},contents:[responsive('MPREshelf','Shelf album')]}}],
  };
 };
 const result = await client.browse('UCfixture');
 assert.deepEqual(result.albums.map((album: any) => album.title), ['Shelf album','Secret Combination']);
 assert.equal(calls[1].params,'fixture-params');
});
